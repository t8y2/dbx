use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use reqwest::Client as HttpClient;
use serde_json::{Map, Value};
use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{http_client_builder, with_connection_timeout};
use crate::types::QueryResult;

const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

const QUERY_VALUE_ENCODE_SET: &AsciiSet = &PATH_SEGMENT_ENCODE_SET.add(b'&').add(b'=').add(b'+');

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilvusCollectionSchema {
    #[serde(default)]
    pub fields: Vec<MilvusFieldInfo>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilvusFieldInfo {
    pub name: String,
    pub data_type: String,
    pub dimension: Option<u32>,
    #[serde(default)]
    pub primary_key: bool,
    #[serde(default)]
    pub auto_id: bool,
    #[serde(default)]
    pub nullable: bool,
    #[serde(default)]
    pub has_default_value: bool,
    #[serde(default)]
    pub is_function_output: bool,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionInfo {
    pub name: String,
    pub id: String,
    pub dimension: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub milvus_schema: Option<MilvusCollectionSchema>,
    pub kind: Option<String>,
    pub bucket_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VectorDbKind {
    Qdrant,
    Milvus,
    Weaviate,
    ChromaDb,
}

impl VectorDbKind {
    fn label(self) -> &'static str {
        match self {
            VectorDbKind::Qdrant => "Qdrant",
            VectorDbKind::Milvus => "Milvus",
            VectorDbKind::Weaviate => "Weaviate",
            VectorDbKind::ChromaDb => "ChromaDB",
        }
    }
}

#[derive(Clone)]
pub struct VectorClient {
    kind: VectorDbKind,
    http: HttpClient,
    base_url: String,
    auth: Option<VectorAuth>,
    tenant: Option<String>,
    database: Option<String>,
    milvus_v1: Arc<AtomicBool>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum VectorAuth {
    Basic(String, String),
    Bearer(String),
    ApiKey(String),
    ChromaToken(String),
}

impl VectorClient {
    pub fn new(
        kind: VectorDbKind,
        url: &str,
        username: Option<&str>,
        password: Option<&str>,
        accept_invalid_certs: bool,
        timeout: Duration,
    ) -> Self {
        let base_url = url.trim_end_matches('/').to_string();
        let auth = vector_auth(kind, username, password);
        let tenant = if kind == VectorDbKind::ChromaDb {
            username.map(str::trim).filter(|tenant| !tenant.is_empty()).map(str::to_string)
        } else {
            None
        };
        let builder = http_client_builder(timeout).danger_accept_invalid_certs(accept_invalid_certs);
        let http = builder.build().unwrap_or_else(|_| HttpClient::new());
        Self { kind, http, base_url, auth, tenant, database: None, milvus_v1: Arc::default() }
    }

    pub fn with_database(mut self, database: Option<&str>) -> Self {
        self.database = database.map(str::trim).filter(|database| !database.is_empty()).map(str::to_string);
        self
    }

    fn milvus_collections(&self, database: &str) -> reqwest::RequestBuilder {
        if self.milvus_v1.load(Ordering::Relaxed) {
            self.milvus_v1_collections(database)
        } else {
            self.post("/v2/vectordb/collections/list").json(&serde_json::json!({ "dbName": database }))
        }
    }

    fn milvus_v1_collections(&self, database: &str) -> reqwest::RequestBuilder {
        self.get("/v1/vector/collections").query(&[("dbName", database)])
    }

    fn require_milvus_v2(&self) -> Result<(), String> {
        if self.milvus_v1.load(Ordering::Relaxed) {
            return Err("This operation requires the Milvus v2 REST API".to_string());
        }
        Ok(())
    }

    fn milvus_query_path(&self) -> &'static str {
        if self.milvus_v1.load(Ordering::Relaxed) {
            "/v1/vector/query"
        } else {
            "/v2/vectordb/entities/query"
        }
    }

    fn database_or_default(&self) -> &str {
        self.database.as_deref().unwrap_or("default")
    }

    fn chroma_tenant(&self) -> &str {
        self.tenant.as_deref().unwrap_or("default_tenant")
    }

    fn chroma_database(&self) -> &str {
        self.database.as_deref().unwrap_or("default_database")
    }

    fn chroma_collections_path(&self) -> String {
        chroma_collections_path(self.chroma_tenant(), self.chroma_database())
    }

    fn chroma_collection_path(&self, collection: &str, operation: Option<&str>) -> String {
        chroma_collection_path(self.chroma_tenant(), self.chroma_database(), collection, operation)
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.with_auth(self.http.get(format!("{}{}", self.base_url, path)))
    }

    fn post(&self, path: &str) -> reqwest::RequestBuilder {
        self.with_auth(self.http.post(format!("{}{}", self.base_url, path)))
    }

    fn put(&self, path: &str) -> reqwest::RequestBuilder {
        self.with_auth(self.http.put(format!("{}{}", self.base_url, path)))
    }

    fn delete(&self, path: &str) -> reqwest::RequestBuilder {
        self.with_auth(self.http.delete(format!("{}{}", self.base_url, path)))
    }

    fn with_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.auth {
            Some(VectorAuth::Basic(user, pass)) => req.basic_auth(user, Some(pass)),
            Some(VectorAuth::Bearer(token)) => req.bearer_auth(token),
            Some(VectorAuth::ApiKey(token)) => req.header("api-key", token),
            Some(VectorAuth::ChromaToken(token)) => req.header("x-chroma-token", token),
            None => req,
        }
    }
}

fn test_connection_request(client: &VectorClient) -> reqwest::RequestBuilder {
    match client.kind {
        VectorDbKind::Qdrant => client.get("/collections"),
        VectorDbKind::Milvus => client.milvus_collections(client.database_or_default()),
        VectorDbKind::Weaviate => client.get("/v1/meta"),
        VectorDbKind::ChromaDb => client.get(&client.chroma_collections_path()),
    }
}

fn vector_auth(kind: VectorDbKind, username: Option<&str>, password: Option<&str>) -> Option<VectorAuth> {
    let username = username.unwrap_or("").trim();
    let password = password.unwrap_or("");
    match kind {
        VectorDbKind::Qdrant if !username.is_empty() => {
            Some(VectorAuth::Basic(username.to_string(), password.to_string()))
        }
        VectorDbKind::Qdrant if !password.is_empty() => Some(VectorAuth::ApiKey(password.to_string())),
        VectorDbKind::Qdrant => None,
        VectorDbKind::Milvus if !username.is_empty() => Some(VectorAuth::Bearer(format!("{username}:{password}"))),
        VectorDbKind::Milvus => None,
        VectorDbKind::Weaviate if !password.is_empty() => Some(VectorAuth::Bearer(password.to_string())),
        VectorDbKind::Weaviate => None,
        VectorDbKind::ChromaDb if !password.is_empty() => Some(VectorAuth::ChromaToken(password.to_string())),
        VectorDbKind::ChromaDb => None,
    }
}

pub async fn test_connection(client: &VectorClient, timeout: Duration) -> Result<(), String> {
    let label = client.kind.label();
    with_connection_timeout(label, timeout, async {
        let v2_probe = client.kind == VectorDbKind::Milvus && !client.milvus_v1.load(Ordering::Relaxed);
        let response =
            test_connection_request(client).send().await.map_err(|e| format!("{label} connection failed: {e}"))?;
        if v2_probe && response.status() == reqwest::StatusCode::NOT_FOUND {
            let detail = response.text().await.map_err(|e| format!("{label} connection failed: {e}"))?;
            if let Some(error) = serde_json::from_str::<Value>(&detail).ok().as_ref().and_then(milvus_business_error) {
                return Err(error);
            }
            let body = send_json(client.milvus_v1_collections(client.database_or_default()), client.kind).await?;
            if !matches!(body["code"].as_i64(), Some(0 | 200))
                || !body["data"].as_array().is_some_and(|items| {
                    items.iter().all(|item| item.as_str().is_some_and(|name| !name.trim().is_empty()))
                })
            {
                return Err("Milvus v2 returned 404 and v1 returned an invalid collection list".to_string());
            }
            client.milvus_v1.store(true, Ordering::Relaxed);
            return Ok(());
        }
        parse_json_response(response, client.kind).await.map(|_| ())
    })
    .await
}

pub async fn list_collections(client: &VectorClient) -> Result<Vec<CollectionInfo>, String> {
    list_collections_with_db(client, "").await
}

/// List collections, passing an optional database name (used by Milvus).
pub async fn list_collections_with_db(client: &VectorClient, database: &str) -> Result<Vec<CollectionInfo>, String> {
    match client.kind {
        VectorDbKind::Qdrant => list_qdrant_collections(client).await,
        VectorDbKind::Milvus => list_milvus_collections(client, database).await,
        VectorDbKind::Weaviate => list_weaviate_collections(client).await,
        VectorDbKind::ChromaDb => list_chroma_collections(client).await,
    }
}

/// List databases for a vector connection.
/// Milvus supports multiple databases; other vector stores expose a single "default" namespace.
pub async fn list_databases(client: &VectorClient) -> Result<Vec<String>, String> {
    match client.kind {
        VectorDbKind::Milvus => list_milvus_databases(client).await,
        _ => Ok(vec!["default".to_string()]),
    }
}

/// Drop a Milvus database through the v2 REST API.
pub async fn drop_database(client: &VectorClient, database: &str) -> Result<(), String> {
    if client.kind != VectorDbKind::Milvus {
        return Err("Database deletion is only supported for Milvus connections".to_string());
    }
    client.require_milvus_v2()?;
    send_json(client.post("/v2/vectordb/databases/drop").json(&serde_json::json!({ "dbName": database })), client.kind)
        .await
        .map(|_| ())
}

/// Drop a Milvus collection through the v2 REST API.
pub async fn drop_collection(client: &VectorClient, database: &str, collection: &str) -> Result<(), String> {
    if client.kind != VectorDbKind::Milvus {
        return Err("Collection deletion is only supported for Milvus connections".to_string());
    }
    client.require_milvus_v2()?;
    send_json(
        client
            .post("/v2/vectordb/collections/drop")
            .json(&serde_json::json!({ "dbName": database, "collectionName": collection })),
        client.kind,
    )
    .await
    .map(|_| ())
}

fn validate_milvus_collection_rename(
    client: &VectorClient,
    database: &str,
    source_collection: &str,
    target_collection: &str,
) -> Result<(), String> {
    if client.kind != VectorDbKind::Milvus {
        return Err("Collection rename is only supported for Milvus connections".to_string());
    }
    if database.is_empty() {
        return Err("Database name must not be empty".to_string());
    }
    if source_collection.is_empty() {
        return Err("Source collection name must not be empty".to_string());
    }
    if target_collection.is_empty() {
        return Err("Target collection name must not be empty".to_string());
    }
    if source_collection == target_collection {
        return Err("Source and target collection names must differ".to_string());
    }
    Ok(())
}

/// Rename a Milvus collection through the v2 REST API.
pub async fn rename_collection(
    client: &VectorClient,
    database: &str,
    collection: &str,
    new_name: &str,
) -> Result<(), String> {
    validate_milvus_collection_rename(client, database, collection, new_name)?;
    client.require_milvus_v2()?;
    send_json(
        client.post("/v2/vectordb/collections/rename").json(&serde_json::json!({
            "dbName": database,
            "collectionName": collection,
            "newCollectionName": new_name,
        })),
        client.kind,
    )
    .await
    .map(|_| ())
}

async fn list_milvus_databases(client: &VectorClient) -> Result<Vec<String>, String> {
    if client.milvus_v1.load(Ordering::Relaxed) {
        return Ok(vec![client.database_or_default().to_string()]);
    }
    // Older Milvus versions (pre-2.2) do not expose the databases endpoint; fall back to the
    // configured database (or "default") so the connection stays browsable instead of failing the whole tree load.
    //
    // The endpoint rejects a bodyless POST with `{"code":1801,...}` (HTTP 200, no `data` field),
    // so send an empty JSON object like every other Milvus v2 endpoint.
    let body =
        match send_json(client.post("/v2/vectordb/databases/list").json(&serde_json::json!({})), client.kind).await {
            Ok(body) => body,
            Err(_) => return Ok(vec![client.database_or_default().to_string()]),
        };
    Ok(milvus_database_names(&body, client.database_or_default()))
}

fn milvus_database_names(body: &Value, configured_database: &str) -> Vec<String> {
    let has_database_list = body.get("data").is_some_and(Value::is_array);
    let mut names: Vec<String> = match body.get("data") {
        Some(Value::Array(items)) => items.iter().filter_map(milvus_database_name_from_item).collect(),
        _ => Vec::new(),
    };
    // Only use the configured database as a compatibility fallback when the
    // server does not return a database list. This lets a successfully dropped
    // database disappear from the sidebar instead of being re-added locally.
    if !has_database_list && !names.iter().any(|name| name == configured_database) {
        names.push(configured_database.to_string());
    }
    names.sort();
    names.dedup();
    names
}

fn milvus_database_name_from_item(item: &Value) -> Option<String> {
    item.as_str()
        .map(str::to_string)
        .or_else(|| item.get("dbName").and_then(Value::as_str).map(str::to_string))
        .or_else(|| item.get("name").and_then(Value::as_str).map(str::to_string))
}

async fn list_qdrant_collections(client: &VectorClient) -> Result<Vec<CollectionInfo>, String> {
    let body = send_json(client.get("/collections"), client.kind).await?;
    let mut infos: Vec<CollectionInfo> = body
        .pointer("/result/collections")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?;
            Some(CollectionInfo { name: name.to_string(), id: name.to_string(), ..Default::default() })
        })
        .collect();
    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

async fn list_milvus_collections(client: &VectorClient, database: &str) -> Result<Vec<CollectionInfo>, String> {
    let db_name = if database.is_empty() { client.database_or_default() } else { database };
    let body = send_json(client.milvus_collections(db_name), client.kind).await?;
    let mut infos: Vec<CollectionInfo> = match body.get("data") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                let name = collection_name_from_milvus_item(item)?;
                Some(CollectionInfo { name: name.clone(), id: name, ..Default::default() })
            })
            .collect(),
        _ => Vec::new(),
    };
    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

fn collection_name_from_milvus_item(item: &Value) -> Option<String> {
    item.as_str()
        .map(str::to_string)
        .or_else(|| item.get("collectionName").and_then(Value::as_str).map(str::to_string))
        .or_else(|| item.get("name").and_then(Value::as_str).map(str::to_string))
}

async fn list_weaviate_collections(client: &VectorClient) -> Result<Vec<CollectionInfo>, String> {
    let body = send_json(client.get("/v1/schema"), client.kind).await?;
    let mut infos: Vec<CollectionInfo> = weaviate_collection_names_from_schema(&body)
        .into_iter()
        .map(|name| CollectionInfo { name: name.clone(), id: name, ..Default::default() })
        .collect();
    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

async fn list_chroma_collections(client: &VectorClient) -> Result<Vec<CollectionInfo>, String> {
    let body = send_json(client.get(&client.chroma_collections_path()), client.kind).await?;
    let mut infos: Vec<CollectionInfo> = body
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?;
            let id = item.get("id").and_then(Value::as_str)?;
            let dimension = item.get("dimension").and_then(|v| v.as_u64()).map(|d| d as u32);
            Some(CollectionInfo { name: name.to_string(), id: id.to_string(), dimension, ..Default::default() })
        })
        .collect();
    infos.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(infos)
}

pub async fn get_collection_detail(
    client: &VectorClient,
    database: &str,
    collection: &str,
) -> Result<CollectionInfo, String> {
    match client.kind {
        VectorDbKind::Qdrant => get_qdrant_collection_detail(client, collection).await,
        VectorDbKind::Milvus => get_milvus_collection_detail(client, database, collection).await,
        VectorDbKind::Weaviate => get_weaviate_collection_detail(client, collection).await,
        VectorDbKind::ChromaDb => get_chroma_collection_detail(client, collection).await,
    }
}

async fn get_weaviate_collection_detail(client: &VectorClient, collection: &str) -> Result<CollectionInfo, String> {
    let query = format!("{{ Get {{ {collection}(limit: 1) {{ _additional {{ vector }} }} }} }}");
    let dimension =
        match send_json(client.post("/v1/graphql").json(&serde_json::json!({ "query": query })), client.kind).await {
            Ok(body) => weaviate_vector_dimension_from_graphql(&body, collection),
            Err(_) => None,
        };
    Ok(CollectionInfo { name: collection.to_string(), id: collection.to_string(), dimension, ..Default::default() })
}

async fn get_qdrant_collection_detail(client: &VectorClient, collection: &str) -> Result<CollectionInfo, String> {
    let body = send_json(client.get(&format!("/collections/{}", path_segment(collection))), client.kind).await?;
    let dim = body
        .pointer("/result/config/params/vectors/size")
        .and_then(Value::as_u64)
        .or_else(|| {
            body.pointer("/result/config/params/vectors")
                .and_then(Value::as_object)
                .and_then(|obj| obj.values().find_map(|v| v.get("size").and_then(|s| s.as_u64())))
        })
        .map(|d| d as u32);
    Ok(CollectionInfo {
        name: collection.to_string(),
        id: collection.to_string(),
        dimension: dim,
        ..Default::default()
    })
}

fn milvus_data_type(field: &Value) -> Option<String> {
    field.get("dataType").and_then(Value::as_str).map(str::to_string).or_else(|| match field.get("type")? {
        Value::String(data_type) => Some(data_type.clone()),
        Value::Number(code) => code.as_i64().and_then(milvus_data_type_from_code).map(str::to_string),
        _ => None,
    })
}

fn milvus_data_type_from_code(code: i64) -> Option<&'static str> {
    Some(match code {
        1 => "Bool",
        2 => "Int8",
        3 => "Int16",
        4 => "Int32",
        5 => "Int64",
        10 => "Float",
        11 => "Double",
        20 => "String",
        21 => "VarChar",
        22 => "Array",
        23 => "JSON",
        24 => "Geometry",
        100 => "BinaryVector",
        101 => "FloatVector",
        102 => "Float16Vector",
        103 => "BFloat16Vector",
        104 => "SparseFloatVector",
        105 => "Int8Vector",
        _ => return None,
    })
}

fn milvus_dimension(field: &Value) -> Option<u32> {
    let value = field.pointer("/elementTypeParams/dim").or_else(|| {
        field
            .get("params")
            .and_then(Value::as_array)
            .and_then(|params| params.iter().find(|param| param.get("key").and_then(Value::as_str) == Some("dim")))
            .and_then(|param| param.get("value"))
    })?;
    value.as_u64().and_then(|dimension| dimension.try_into().ok()).or_else(|| value.as_str()?.parse().ok())
}

fn milvus_flag(field: &Value, names: &[&str]) -> bool {
    names.iter().find_map(|name| field.get(name)).and_then(Value::as_bool).unwrap_or(false)
}

fn is_milvus_vector_data_type(data_type: &str) -> bool {
    data_type.ends_with("Vector")
}

fn milvus_field_info(field: &Value) -> Option<MilvusFieldInfo> {
    let name = field.get("fieldName").or_else(|| field.get("name"))?.as_str()?.to_string();
    let raw_type = milvus_data_type(field)?;
    // REST v1 includes the vector dimension or string length in the type name.
    let sized = raw_type
        .strip_suffix(')')
        .and_then(|s| s.split_once('('))
        .and_then(|(name, size)| Some((name, size.parse::<u32>().ok()?)));
    let data_type = sized.map_or(raw_type.as_str(), |(name, _)| name).to_string();
    Some(MilvusFieldInfo {
        name,
        dimension: is_milvus_vector_data_type(&data_type)
            .then(|| milvus_dimension(field).or_else(|| sized.map(|(_, size)| size)))
            .flatten(),
        data_type,
        primary_key: milvus_flag(field, &["primaryKey", "isPrimaryKey", "is_primary_key"]),
        auto_id: milvus_flag(field, &["autoId", "auto_id"]),
        nullable: field.get("nullable").and_then(Value::as_bool).unwrap_or(false),
        has_default_value: field.get("defaultValue").is_some_and(|value| !value.is_null()),
        is_function_output: milvus_flag(field, &["isFunctionOutput", "is_function_output"]),
    })
}

fn milvus_collection_schema(fields: &[Value]) -> MilvusCollectionSchema {
    MilvusCollectionSchema { fields: fields.iter().filter_map(milvus_field_info).collect() }
}

async fn get_milvus_collection_detail(
    client: &VectorClient,
    database: &str,
    collection: &str,
) -> Result<CollectionInfo, String> {
    let db_name = if database.is_empty() { client.database_or_default() } else { database };
    let request = if client.milvus_v1.load(Ordering::Relaxed) {
        client.get("/v1/vector/collections/describe").query(&[("dbName", db_name), ("collectionName", collection)])
    } else {
        client
            .post("/v2/vectordb/collections/describe")
            .json(&serde_json::json!({ "dbName": db_name, "collectionName": collection }))
    };
    let body = send_json(request, client.kind).await?;
    if !matches!(body.get("code").and_then(Value::as_i64), Some(0 | 200)) {
        let msg = body.get("message").and_then(Value::as_str).unwrap_or("unknown error");
        return Err(format!("Milvus collection detail error: {msg}"));
    }
    let milvus_schema =
        body.pointer("/data/fields").and_then(Value::as_array).map(|fields| milvus_collection_schema(fields));
    let dimension = milvus_schema
        .as_ref()
        .and_then(|schema| schema.fields.iter().find(|field| is_milvus_vector_data_type(&field.data_type)))
        .and_then(|field| field.dimension);
    Ok(CollectionInfo {
        name: collection.to_string(),
        id: collection.to_string(),
        dimension,
        milvus_schema,
        ..Default::default()
    })
}

async fn get_chroma_collection_detail(client: &VectorClient, collection: &str) -> Result<CollectionInfo, String> {
    let body = send_json(client.get(&client.chroma_collection_path(collection, None)), client.kind).await?;
    let name = body.get("name").and_then(Value::as_str).unwrap_or(collection);
    let id = body.get("id").and_then(Value::as_str).unwrap_or(collection);
    let dimension = body.get("dimension").and_then(|v| v.as_u64()).map(|d| d as u32);
    Ok(CollectionInfo { name: name.to_string(), id: id.to_string(), dimension, ..Default::default() })
}

fn chroma_get_response_to_rows(body: &Value) -> Vec<Value> {
    let flatten = |key: &str| -> Vec<Value> {
        let raw = body.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        let is_nested = raw.first().and_then(|v| v.as_array()).is_some();
        if is_nested {
            raw.iter().flat_map(|v| v.as_array().cloned().unwrap_or_default()).collect()
        } else {
            raw
        }
    };

    let ids = flatten("ids");
    let documents = flatten("documents");
    let metadatas = flatten("metadatas");
    let distances = flatten("distances");

    ids.into_iter()
        .enumerate()
        .map(|(i, id_val)| {
            let mut row = serde_json::Map::new();
            row.insert("id".to_string(), id_val);
            if let Some(doc) = documents.get(i) {
                row.insert("document".to_string(), doc.clone());
            }
            if let Some(dist) = distances.get(i) {
                row.insert("distance".to_string(), dist.clone());
            }
            if let Some(metadata) = metadatas.get(i) {
                row.insert("metadata".to_string(), metadata.clone());
            }
            Value::Object(flatten_wrapper_once(row, "metadata"))
        })
        .collect()
}

fn weaviate_graphql_to_rows(body: &Value) -> Option<Vec<Value>> {
    let get_obj = body.pointer("/data/Get")?.as_object()?;
    let (_class_name, items) = get_obj.iter().next()?;
    let items = items.as_array()?;
    Some(
        items
            .iter()
            .map(|item| {
                let obj = match item {
                    Value::Object(m) => m.clone(),
                    _ => return item.clone(),
                };
                Value::Object(flatten_wrapper_once(obj, "_additional"))
            })
            .collect(),
    )
}

fn weaviate_vector_dimension_from_graphql(body: &Value, collection: &str) -> Option<u32> {
    let vector = body
        .get("data")?
        .get("Get")?
        .get(collection)?
        .as_array()?
        .first()?
        .pointer("/_additional/vector")?
        .as_array()?;
    u32::try_from(vector.len()).ok().filter(|dimension| *dimension > 0)
}

fn weaviate_collection_names_from_schema(body: &Value) -> Vec<String> {
    body.get("classes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("class").and_then(Value::as_str).map(str::to_string))
        .collect()
}

pub async fn find_documents(
    client: &VectorClient,
    database: &str,
    collection: &str,
    skip: u64,
    limit: i64,
) -> Result<crate::db::document_result::DocumentQueryResult, String> {
    if client.kind == VectorDbKind::ChromaDb {
        let start = std::time::Instant::now();
        let resp = client
            .post(&client.chroma_collection_path(collection, Some("get")))
            .json(&serde_json::json!({
                "limit": limit.max(1) as u64,
                "offset": skip,
                "include": ["documents", "metadatas"],
            }))
            .send()
            .await
            .map_err(|e| format!("ChromaDB request failed: {}", format_reqwest_error(&e)))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("ChromaDB error ({status}): {body}"));
        }
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        let rows = chroma_get_response_to_rows(&body);
        let result = values_to_query_result(rows, start);
        let documents = result
            .rows
            .into_iter()
            .map(|row| {
                let mut map = serde_json::Map::new();
                for (idx, col) in result.columns.iter().enumerate() {
                    map.insert(col.clone(), row.get(idx).cloned().unwrap_or(Value::Null));
                }
                Value::Object(map)
            })
            .collect();
        return Ok(crate::db::document_result::DocumentQueryResult {
            documents,
            raw_documents: None,
            extended_documents: None,
            total: result.affected_rows,
            total_is_exact: true,
            next_cursor: None,
        });
    }

    let query = match client.kind {
        VectorDbKind::Qdrant => format!(
            "POST /collections/{}/points/scroll\n{}",
            path_segment(collection),
            serde_json::json!({
                "limit": limit.max(1) as u64,
                "offset": if skip == 0 { Value::Null } else { Value::from(skip) },
                "with_payload": true,
                "with_vector": false,
            })
        ),
        VectorDbKind::Milvus => format!(
            "POST {}\n{}",
            client.milvus_query_path(),
            serde_json::json!({
                "dbName": if database.is_empty() { client.database_or_default() } else { database },
                "collectionName": collection,
                "filter": "",
                "limit": limit.max(1) as u64,
                "offset": skip,
                "outputFields": ["*"],
            })
        ),
        VectorDbKind::Weaviate => {
            format!("GET /v1/objects?class={}&limit={}&offset={}", query_value(collection), limit.max(1), skip)
        }
        VectorDbKind::ChromaDb => unreachable!("ChromaDB handled above"),
    };
    let result = execute_rest_query(client, &query).await?;
    let documents = result
        .rows
        .into_iter()
        .map(|row| {
            let mut map = Map::new();
            for (idx, column) in result.columns.iter().enumerate() {
                map.insert(column.clone(), row.get(idx).cloned().unwrap_or(Value::Null));
            }
            Value::Object(map)
        })
        .collect();
    Ok(crate::db::document_result::DocumentQueryResult {
        documents,
        raw_documents: None,
        extended_documents: None,
        total: result.affected_rows,
        total_is_exact: true,
        next_cursor: None,
    })
}

pub async fn execute_rest_query(client: &VectorClient, input: &str) -> Result<QueryResult, String> {
    let start = Instant::now();
    let request = parse_rest_query(client, input).await?;
    let origin = request
        .try_clone()
        .and_then(|request| request.build().ok())
        .map(|request| response_origin(client, &request))
        .unwrap_or(ResponseOrigin::Generic);
    let resp = request.send().await.map_err(|e| format!("{} request failed: {e}", client.kind.label()))?;
    let status = resp.status().as_u16();
    let body = resp.json::<Value>().await.unwrap_or(Value::Null);
    rest_query_result(client.kind, origin, status, body, start)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResponseOrigin {
    Generic,
    QdrantPointsObject,
    QdrantPointsList,
    WeaviateRestObjects,
    WeaviateGraphqlGet,
    ChromaRecords,
}

fn response_origin(client: &VectorClient, request: &reqwest::Request) -> ResponseOrigin {
    let Some(base_url) = reqwest::Url::parse(&client.base_url).ok() else {
        return ResponseOrigin::Generic;
    };
    let base_path = base_url.path().trim_end_matches('/');
    let Some(endpoint_path) = request.url().path().strip_prefix(base_path).filter(|path| path.starts_with('/')) else {
        return ResponseOrigin::Generic;
    };
    let segments: Vec<_> = endpoint_path.split('/').filter(|segment| !segment.is_empty()).collect();
    if request.method() != reqwest::Method::POST && request.method() != reqwest::Method::GET {
        return ResponseOrigin::Generic;
    }
    match (client.kind, request.method().as_str(), segments.as_slice()) {
        (VectorDbKind::Qdrant, "POST", ["collections", _, "points", "scroll" | "query"]) => {
            ResponseOrigin::QdrantPointsObject
        }
        (VectorDbKind::Qdrant, "POST", ["collections", _, "points"])
        | (VectorDbKind::Qdrant, "POST", ["collections", _, "points", "search" | "recommend" | "discover"]) => {
            ResponseOrigin::QdrantPointsList
        }
        (VectorDbKind::Weaviate, "GET", ["v1", "objects"]) => ResponseOrigin::WeaviateRestObjects,
        (VectorDbKind::Weaviate, "POST", ["v1", "graphql"]) => ResponseOrigin::WeaviateGraphqlGet,
        (
            VectorDbKind::ChromaDb,
            "POST",
            ["api", "v2", "tenants", _, "databases", _, "collections", _, "get" | "query"],
        ) => ResponseOrigin::ChromaRecords,
        _ => ResponseOrigin::Generic,
    }
}

fn rest_query_result(
    kind: VectorDbKind,
    origin: ResponseOrigin,
    status: u16,
    body: Value,
    start: Instant,
) -> Result<QueryResult, String> {
    if !(200..300).contains(&status) {
        let detail = serde_json::to_string_pretty(&body).unwrap_or_else(|_| body.to_string());
        return Err(format!("{} error ({status}): {detail}", kind.label()));
    }
    if kind == VectorDbKind::Milvus {
        if let Some(error) = milvus_business_error(&body) {
            return Err(error);
        }
    }
    Ok(json_to_query_result(kind, origin, status, body, start))
}

// Milvus REST uses HTTP-style code 200 for success, while some responses use gRPC-style code 0.
fn milvus_business_error(body: &Value) -> Option<String> {
    let code = body.get("code").and_then(Value::as_i64)?;
    if code == 0 || code == 200 {
        return None;
    }
    let detail = body
        .get("message")
        .or_else(|| body.get("msg"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| serde_json::to_string_pretty(body).unwrap_or_else(|_| body.to_string()));
    Some(format!("Milvus error (code {code}): {detail}"))
}

async fn milvus_collection_query(client: &VectorClient, mut body: Value) -> Result<reqwest::RequestBuilder, String> {
    if client.milvus_v1.load(Ordering::Relaxed) && body["filter"].as_str() == Some("") {
        // REST v1 requires a non-empty expression. Only synthesize one for a
        // bounded browse request. Primary keys are non-null in Milvus.
        let collection =
            body["collectionName"].as_str().filter(|s| !s.is_empty()).ok_or("Missing Milvus collection")?;
        if body["limit"].as_u64().unwrap_or_default() == 0 {
            return Err("Milvus v1 browsing requires a positive limit".into());
        }
        let database = body["dbName"].as_str().unwrap_or_default();
        let detail = get_milvus_collection_detail(client, database, collection).await?;
        let key = detail
            .milvus_schema
            .and_then(|schema| schema.fields.into_iter().find(|field| field.primary_key))
            .ok_or("Milvus v1 browsing requires a primary key")?;
        let name = key.name;
        if name.is_empty()
            || name.starts_with(|c: char| c.is_ascii_digit())
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err("Unsupported Milvus primary key name".into());
        }
        let value = match key.data_type.as_str() {
            "Int64" => "0",
            "VarChar" | "String" => "\"\"",
            _ => return Err("Unsupported Milvus primary key type".into()),
        };
        body["filter"] = Value::String(format!("{name} == {value} or {name} != {value}"));
    }
    Ok(client.post(client.milvus_query_path()).json(&body))
}

async fn parse_rest_query(client: &VectorClient, input: &str) -> Result<reqwest::RequestBuilder, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(format!("{} query cannot be empty", client.kind.label()));
    }

    if !starts_with_http_method(trimmed) {
        return default_collection_query(client, trimmed).await;
    }

    let (head, body) = trimmed.split_once('\n').map_or((trimmed, ""), |(head, body)| (head.trim(), body.trim()));
    let mut parts = head.split_whitespace();
    let method = parts.next().unwrap_or("").to_ascii_uppercase();
    let path = parts.next().ok_or_else(|| "Vector query path is required".to_string())?;
    let path = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    if client.kind == VectorDbKind::Milvus && client.milvus_v1.load(Ordering::Relaxed) {
        let endpoint = path.trim_end_matches('/');
        if method == "POST" && matches!(endpoint, "/v2/vectordb/entities/query" | "/v1/vector/query") {
            let mut json: Value =
                serde_json::from_str(body).map_err(|e| format!("Vector query body must be JSON: {e}"))?;
            if endpoint == "/v2/vectordb/entities/query" {
                let options = json.as_object_mut().ok_or("Milvus query body must be a JSON object")?;
                // The v1 server silently ignores unrecognized fields, including v2 partition and consistency options.
                if let Some(option) = options.keys().find(|option| {
                    !matches!(
                        option.as_str(),
                        "dbName" | "collectionName" | "filter" | "limit" | "offset" | "outputFields"
                    )
                }) {
                    return Err(format!("Milvus query option '{option}' requires the Milvus v2 REST API"));
                }
                // The v2 query endpoint defaults to an empty filter and a limit of 100.
                let filter = options.entry("filter").or_insert_with(|| Value::String(String::new()));
                if filter.as_str() == Some("") {
                    options.entry("limit").or_insert_with(|| Value::from(100));
                }
            }
            return milvus_collection_query(client, json).await;
        }
        if endpoint.starts_with("/v2/vectordb/") {
            client.require_milvus_v2()?;
        }
    }
    let req = match method.as_str() {
        "GET" => client.get(&path),
        "POST" => client.post(&path),
        "PUT" => client.put(&path),
        "DELETE" => client.delete(&path),
        other => return Err(format!("Unsupported vector REST method: {other}")),
    };
    if body.is_empty() {
        Ok(req)
    } else {
        let json: Value = serde_json::from_str(body).map_err(|e| format!("Vector query body must be JSON: {e}"))?;
        Ok(req.json(&json))
    }
}

async fn default_collection_query(client: &VectorClient, collection: &str) -> Result<reqwest::RequestBuilder, String> {
    let collection = collection.trim();
    if collection.is_empty() {
        return Err("Vector collection name cannot be empty".to_string());
    }
    match client.kind {
        VectorDbKind::Qdrant => Ok(client
            .post(&format!("/collections/{}/points/scroll", path_segment(collection)))
            .json(&serde_json::json!({ "limit": 100, "with_payload": true, "with_vector": false }))),
        VectorDbKind::Milvus => {
            milvus_collection_query(
                client,
                serde_json::json!({
                    "dbName": client.database_or_default(),
                    "collectionName": collection,
                    "filter": "",
                    "limit": 100,
                    "outputFields": ["*"],
                }),
            )
            .await
        }
        VectorDbKind::Weaviate => Ok(client.get(&format!("/v1/objects?class={}&limit=100", query_value(collection)))),
        VectorDbKind::ChromaDb => Ok(client
            .post(&client.chroma_collection_path(collection, Some("get")))
            .json(&serde_json::json!({"limit": 100, "include": ["documents", "metadatas"]}))),
    }
}

fn starts_with_http_method(input: &str) -> bool {
    ["GET ", "POST ", "PUT ", "DELETE "].iter().any(|prefix| input.to_ascii_uppercase().starts_with(prefix))
}

pub fn path_segment(value: &str) -> String {
    utf8_percent_encode(value, PATH_SEGMENT_ENCODE_SET).to_string()
}

pub fn chroma_collections_path(tenant: &str, database: &str) -> String {
    let tenant = tenant.trim();
    let database = database.trim();
    format!(
        "/api/v2/tenants/{}/databases/{}/collections",
        path_segment(if tenant.is_empty() { "default_tenant" } else { tenant }),
        path_segment(if database.is_empty() { "default_database" } else { database })
    )
}

pub fn chroma_collection_path(tenant: &str, database: &str, collection: &str, operation: Option<&str>) -> String {
    let mut path = format!("{}/{}", chroma_collections_path(tenant, database), path_segment(collection));
    if let Some(operation) = operation {
        path.push('/');
        path.push_str(&path_segment(operation));
    }
    path
}

pub fn query_value(value: &str) -> String {
    utf8_percent_encode(value, QUERY_VALUE_ENCODE_SET).to_string()
}

async fn send_json(req: reqwest::RequestBuilder, kind: VectorDbKind) -> Result<Value, String> {
    let label = kind.label();
    let resp = req.send().await.map_err(|e| format!("{label} request failed: {e}"))?;
    parse_json_response(resp, kind).await
}

async fn parse_json_response(resp: reqwest::Response, kind: VectorDbKind) -> Result<Value, String> {
    let label = kind.label();
    let resp = ensure_success(label, resp).await?;
    let body = resp.json().await.map_err(|e| format!("{label} parse error: {e}"))?;
    if kind == VectorDbKind::Milvus {
        if let Some(error) = milvus_business_error(&body) {
            return Err(error);
        }
    }
    Ok(body)
}

async fn ensure_success(label: &str, resp: reqwest::Response) -> Result<reqwest::Response, String> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    Err(format!("{label} error ({status}): {body}"))
}

fn json_to_query_result(
    kind: VectorDbKind,
    origin: ResponseOrigin,
    status: u16,
    body: Value,
    start: Instant,
) -> QueryResult {
    let rows = match (kind, origin) {
        (VectorDbKind::Qdrant, ResponseOrigin::QdrantPointsObject) => {
            body.pointer("/result/points").and_then(Value::as_array).cloned().map(|items| adapt_rows(items, "payload"))
        }
        (VectorDbKind::Qdrant, ResponseOrigin::QdrantPointsList) => {
            body.get("result").and_then(Value::as_array).cloned().map(|items| adapt_rows(items, "payload"))
        }
        (VectorDbKind::Weaviate, ResponseOrigin::WeaviateRestObjects) => {
            body.get("objects").and_then(Value::as_array).cloned().map(|items| adapt_rows(items, "properties"))
        }
        (VectorDbKind::Weaviate, ResponseOrigin::WeaviateGraphqlGet) => weaviate_graphql_to_rows(&body),
        (VectorDbKind::ChromaDb, ResponseOrigin::ChromaRecords)
            if body.get("ids").and_then(Value::as_array).is_some()
                && body.get("documents").and_then(Value::as_array).is_some() =>
        {
            Some(chroma_get_response_to_rows(&body))
        }
        _ => None,
    };
    if let Some(items) = rows {
        return values_to_query_result(items, start);
    }
    // Unknown and management responses may still contain a generic array of rows.
    let generic_rows = body
        .pointer("/result/points")
        .or_else(|| body.pointer("/result/collections"))
        .or_else(|| body.get("result"))
        .or_else(|| body.get("data"))
        .or_else(|| body.get("objects"))
        .and_then(Value::as_array)
        .cloned();
    if let Some(items) = generic_rows {
        return values_to_query_result(items, start);
    }
    QueryResult {
        columns: vec!["status".to_string(), "response".to_string()],
        column_types: Vec::new(),
        deferred_large_value_cells: Vec::new(),
        column_sortables: vec![],
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: vec![],
        rows: vec![vec![
            Value::Number(status.into()),
            Value::String(serde_json::to_string_pretty(&body).unwrap_or_else(|_| body.to_string())),
        ]],
        affected_rows: 0,
        execution_time_ms: start.elapsed().as_millis(),
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated: false,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

fn values_to_query_result(items: Vec<Value>, start: Instant) -> QueryResult {
    let docs: Vec<Map<String, Value>> = items.into_iter().map(normalize_row_object).collect();
    let mut columns = Vec::<String>::new();
    for doc in &docs {
        for key in doc.keys() {
            if !columns.contains(key) {
                columns.push(key.clone());
            }
        }
    }
    if columns.is_empty() {
        columns.push("value".to_string());
    }
    let rows: Vec<Vec<Value>> = docs
        .iter()
        .map(|doc| columns.iter().map(|column| doc.get(column).cloned().unwrap_or(Value::Null)).collect())
        .collect();
    QueryResult {
        columns,
        column_types: Vec::new(),
        deferred_large_value_cells: Vec::new(),
        column_sortables: vec![],
        spatial_columns: vec![],
        raw_key_cells: Vec::new(),
        raw_blob_cells: None,
        spatial_values: vec![],
        affected_rows: rows.len() as u64,
        rows,
        execution_time_ms: start.elapsed().as_millis(),
        server_execute_time_us: None,
        query_timings_ms: None,
        truncated: false,
        session_id: None,
        has_more: false,
        elasticsearch_raw_body: None,
        messages: Vec::new(),
    }
}

fn normalize_row_object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(object) => object,
        other => {
            let mut object = Map::new();
            object.insert("value".to_string(), other);
            object
        }
    }
}

fn adapt_rows(items: Vec<Value>, wrapper: &str) -> Vec<Value> {
    items
        .into_iter()
        .map(|item| match item {
            Value::Object(row) => Value::Object(flatten_wrapper_once(row, wrapper)),
            other => other,
        })
        .collect()
}

fn flatten_wrapper_once(mut row: Map<String, Value>, wrapper: &str) -> Map<String, Value> {
    let Some(Value::Object(fields)) = row.get(wrapper) else {
        return row;
    };
    if fields.keys().any(|key| row.contains_key(key)) {
        return row;
    }
    let Some(Value::Object(fields)) = row.remove(wrapper) else { unreachable!("wrapper type checked above") };
    row.extend(fields);
    row
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut source = err.source();
    while let Some(err) = source {
        let text = err.to_string();
        if !text.is_empty() && !parts.iter().any(|part| part == &text) {
            parts.push(text);
        }
        source = err.source();
    }
    parts.join(": ")
}

#[cfg(test)]
mod tests {
    use super::{
        chroma_get_response_to_rows, default_collection_query, execute_rest_query, find_documents,
        json_to_query_result, milvus_collection_schema, milvus_database_names, parse_rest_query, rename_collection,
        response_origin, rest_query_result, starts_with_http_method, test_connection, test_connection_request,
        vector_auth, weaviate_collection_names_from_schema, weaviate_vector_dimension_from_graphql, CollectionInfo,
        ResponseOrigin, VectorAuth, VectorClient, VectorDbKind,
    };
    use serde_json::{json, Value};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn first_row(result: &crate::types::QueryResult) -> serde_json::Map<String, Value> {
        result.columns.iter().cloned().zip(result.rows[0].iter().cloned()).collect()
    }

    #[test]
    fn graphql_business_properties_and_additional_collision_survive() {
        let result = rest_query_result(
            VectorDbKind::Weaviate,
            ResponseOrigin::WeaviateGraphqlGet,
            200,
            json!({"data":{"Get":{"Article":[{"properties":{"x":2},"id":"business","_additional":{"id":"system"}}]}}}),
            Instant::now(),
        )
        .unwrap();
        assert_eq!(
            first_row(&result),
            json!({"properties":{"x":2},"id":"business","_additional":{"id":"system"}}).as_object().unwrap().clone()
        );
    }

    #[test]
    fn chroma_metadata_collision_survives() {
        let rows = chroma_get_response_to_rows(&json!({
            "ids":["system"],"documents":["body"],"metadatas":[{"id":"business","payload":{"x":1}}]
        }));
        assert_eq!(rows, vec![json!({"id":"system","document":"body","metadata":{"id":"business","payload":{"x":1}}})]);
    }

    #[test]
    fn wrapper_conflicts_and_non_objects_keep_exact_values() {
        for (kind, origin, body, expected) in [
            (
                VectorDbKind::Qdrant,
                ResponseOrigin::QdrantPointsList,
                json!({"result":[{"id":1,"score":0.5,"payload":{"id":9,"title":"a"}}]}),
                json!({"id":1,"score":0.5,"payload":{"id":9,"title":"a"}}),
            ),
            (
                VectorDbKind::Qdrant,
                ResponseOrigin::QdrantPointsList,
                json!({"result":[{"id":1,"payload":{"payload":{"x":1}}}]}),
                json!({"id":1,"payload":{"payload":{"x":1}}}),
            ),
            (
                VectorDbKind::Weaviate,
                ResponseOrigin::WeaviateRestObjects,
                json!({"objects":[{"id":"a","properties":{"id":"b","title":"c"}}]}),
                json!({"id":"a","properties":{"id":"b","title":"c"}}),
            ),
            (
                VectorDbKind::Qdrant,
                ResponseOrigin::QdrantPointsList,
                json!({"result":[{"id":1,"payload":null}]}),
                json!({"id":1,"payload":null}),
            ),
            (
                VectorDbKind::Weaviate,
                ResponseOrigin::WeaviateRestObjects,
                json!({"objects":[{"id":"a","properties":[1,2]}]}),
                json!({"id":"a","properties":[1,2]}),
            ),
        ] {
            let result = json_to_query_result(kind, origin, 200, body, Instant::now());
            assert_eq!(first_row(&result), expected.as_object().unwrap().clone());
        }
    }

    #[test]
    fn generic_and_wrong_engine_envelopes_do_not_flatten_business_names() {
        for (kind, origin, body) in [
            (VectorDbKind::Qdrant, ResponseOrigin::Generic, json!({"result":[{"id":1,"payload":{"x":2}}]})),
            (VectorDbKind::Milvus, ResponseOrigin::QdrantPointsList, json!({"result":[{"id":1,"payload":{"x":2}}]})),
            (VectorDbKind::Weaviate, ResponseOrigin::Generic, json!({"objects":[{"id":1,"properties":{"x":2}}]})),
        ] {
            let result = json_to_query_result(kind, origin, 200, body, Instant::now());
            assert!(first_row(&result).contains_key(if kind == VectorDbKind::Weaviate {
                "properties"
            } else {
                "payload"
            }));
        }
        let management = json_to_query_result(
            VectorDbKind::Qdrant,
            ResponseOrigin::Generic,
            200,
            json!({"result":{"collections":[{"name":"c","payload":{"x":1}}]}}),
            Instant::now(),
        );
        assert_eq!(first_row(&management), json!({"name":"c","payload":{"x":1}}).as_object().unwrap().clone());
    }

    #[test]
    fn graphql_additional_flattens_once_and_keeps_non_object() {
        for (additional, expected) in [
            (json!({"id":"system"}), json!({"properties":{"x":2},"id":"system"})),
            (json!(null), json!({"properties":{"x":2},"_additional":null})),
            (json!({"_additional":{"x":1}}), json!({"properties":{"x":2},"_additional":{"_additional":{"x":1}}})),
        ] {
            let body = json!({"data":{"Get":{"Article":[{"properties":{"x":2},"_additional":additional}]}}});
            let result = json_to_query_result(
                VectorDbKind::Weaviate,
                ResponseOrigin::WeaviateGraphqlGet,
                200,
                body,
                Instant::now(),
            );
            assert_eq!(first_row(&result), expected.as_object().unwrap().clone());
        }
    }

    #[test]
    fn empty_mixed_and_scalar_rows_keep_table_contract() {
        let empty = json_to_query_result(
            VectorDbKind::Qdrant,
            ResponseOrigin::QdrantPointsObject,
            200,
            json!({"result":{"points":[]}}),
            Instant::now(),
        );
        assert_eq!(empty.columns, vec!["value"]);
        assert!(empty.rows.is_empty());

        let mixed = json_to_query_result(
            VectorDbKind::Qdrant,
            ResponseOrigin::QdrantPointsList,
            200,
            json!({"result":[{"id":1,"payload":{}},{"id":2,"payload":{"title":"x"}},7]}),
            Instant::now(),
        );
        assert_eq!(mixed.affected_rows, 3);
        assert_eq!(mixed.columns, vec!["id", "title", "value"]);
        assert_eq!(mixed.rows[0], vec![json!(1), Value::Null, Value::Null]);
        assert_eq!(mixed.rows[1], vec![json!(2), json!("x"), Value::Null]);
        assert_eq!(mixed.rows[2], vec![Value::Null, Value::Null, json!(7)]);
    }

    #[tokio::test]
    async fn source_routes_match_complete_segments_after_query_and_trailing_slash() {
        let qdrant =
            VectorClient::new(VectorDbKind::Qdrant, "http://localhost:6333", None, None, false, Duration::from_secs(1));
        for (query, expected) in [
            ("POST /collections/name%2Fpart/points/scroll/?limit=1", ResponseOrigin::QdrantPointsObject),
            ("POST /collections/name/points/search/?limit=1", ResponseOrigin::QdrantPointsList),
            ("GET /collections/name/points/search", ResponseOrigin::Generic),
            ("POST /collections/name/points/search/batch", ResponseOrigin::Generic),
        ] {
            let request = parse_rest_query(&qdrant, query).await.unwrap().build().unwrap();
            assert_eq!(response_origin(&qdrant, &request), expected);
        }
    }

    #[tokio::test]
    async fn response_origin_matches_endpoints_below_configured_proxy_path() {
        for (kind, query, expected) in [
            (VectorDbKind::Qdrant, "POST /collections/docs/points/scroll", ResponseOrigin::QdrantPointsObject),
            (VectorDbKind::Weaviate, "GET /v1/objects?class=Article", ResponseOrigin::WeaviateRestObjects),
            (VectorDbKind::Weaviate, "POST /v1/graphql", ResponseOrigin::WeaviateGraphqlGet),
            (
                VectorDbKind::ChromaDb,
                "POST /api/v2/tenants/default_tenant/databases/default_database/collections/docs/get",
                ResponseOrigin::ChromaRecords,
            ),
        ] {
            let client = VectorClient::new(
                kind,
                "http://localhost:6333/proxy/vector/",
                None,
                None,
                false,
                Duration::from_secs(1),
            );
            let request = parse_rest_query(&client, query).await.unwrap().build().unwrap();
            assert!(request.url().path().starts_with("/proxy/vector/"));
            assert_eq!(response_origin(&client, &request), expected);
        }
    }

    #[tokio::test]
    async fn prefixed_qdrant_request_flattens_confirmed_point_payload() {
        let (url, request_rx, server) = spawn_recording_json_response_server(json!({
            "result":{"points":[{"id":1,"payload":{"title":"proxied"}}]}
        }))
        .await;
        let client =
            VectorClient::new(VectorDbKind::Qdrant, &format!("{url}/proxy"), None, None, false, Duration::from_secs(1));
        let result = execute_rest_query(&client, "docs").await.unwrap();
        assert_eq!(first_row(&result), json!({"id":1,"title":"proxied"}).as_object().unwrap().clone());
        assert!(request_rx.await.unwrap().starts_with("POST /proxy/collections/docs/points/scroll HTTP/1.1\r\n"));
        server.await.unwrap();
    }

    #[test]
    fn chroma_metadata_preserves_reserved_names_and_missing_values() {
        let rows = chroma_get_response_to_rows(&json!({
            "ids":["a","b","c","d"],"documents":["one","two","three","four"],
            "distances":[0.1,0.2,0.3,0.4],
            "metadatas":[{"document":"business","distance":9},null,{"metadata":{"x":1}}]
        }));
        assert_eq!(
            rows[0],
            json!({"id":"a","document":"one","distance":0.1,"metadata":{"document":"business","distance":9}})
        );
        assert_eq!(rows[1], json!({"id":"b","document":"two","distance":0.2,"metadata":null}));
        assert_eq!(rows[2], json!({"id":"c","document":"three","distance":0.3,"metadata":{"metadata":{"x":1}}}));
        assert_eq!(rows[3], json!({"id":"d","document":"four","distance":0.4}));
    }

    #[tokio::test]
    async fn qdrant_request_routes_select_only_their_point_envelopes() {
        for (query, body, expected_path, flattened) in [
            (
                "docs",
                json!({"result":{"points":[{"id":1,"payload":{"x":2}}]}}),
                "/collections/docs/points/scroll",
                true,
            ),
            (
                "POST /collections/docs/points/query\n{\"query\":[0.1]}",
                json!({"result":{"points":[{"id":1,"payload":{"x":2}}]}}),
                "/collections/docs/points/query",
                true,
            ),
            (
                "POST /collections/docs/points\n{\"ids\":[1]}",
                json!({"result":[{"id":1,"payload":{"x":2}}]}),
                "/collections/docs/points",
                true,
            ),
            (
                "POST /collections/docs/points/search\n{\"vector\":[0.1]}",
                json!({"result":[{"id":1,"payload":{"x":2}}]}),
                "/collections/docs/points/search",
                true,
            ),
            (
                "POST /collections/docs/points/recommend\n{\"positive\":[1]}",
                json!({"result":[{"id":1,"payload":{"x":2}}]}),
                "/collections/docs/points/recommend",
                true,
            ),
            (
                "POST /collections/docs/points/discover\n{\"target\":1}",
                json!({"result":[{"id":1,"payload":{"x":2}}]}),
                "/collections/docs/points/discover",
                true,
            ),
            (
                "POST /collections/docs/points/custom\n{}",
                json!({"result":[{"id":1,"payload":{"x":2}}]}),
                "/collections/docs/points/custom",
                false,
            ),
        ] {
            let (url, request_rx, server) = spawn_recording_json_response_server(body).await;
            let client = VectorClient::new(VectorDbKind::Qdrant, &url, None, None, false, Duration::from_secs(1));
            let result = execute_rest_query(&client, query).await.unwrap();
            let request = request_rx.await.unwrap();
            assert!(request.starts_with(&format!("POST {expected_path} HTTP/1.1\r\n")));
            let row = first_row(&result);
            assert_eq!(row.contains_key("x"), flattened);
            assert_eq!(row.contains_key("payload"), !flattened);
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn weaviate_rest_and_graphql_same_named_properties_remain_distinct() {
        let (url, request_rx, server) = spawn_recording_json_response_server(json!({
            "objects":[{"id":"a","properties":{"title":"REST"}}]
        }))
        .await;
        let client = VectorClient::new(VectorDbKind::Weaviate, &url, None, None, false, Duration::from_secs(1));
        let rest = execute_rest_query(&client, "GET /v1/objects?class=Article&limit=1").await.unwrap();
        assert_eq!(first_row(&rest), json!({"id":"a","title":"REST"}).as_object().unwrap().clone());
        assert!(request_rx.await.unwrap().starts_with("GET /v1/objects?class=Article&limit=1 HTTP/1.1\r\n"));
        server.await.unwrap();

        let (url, request_rx, server) = spawn_recording_json_response_server(json!({
            "data":{"Get":{"Article":[{"properties":{"title":"business"},"_additional":{"id":"system"}}]}}
        }))
        .await;
        let client = VectorClient::new(VectorDbKind::Weaviate, &url, None, None, false, Duration::from_secs(1));
        let graphql = execute_rest_query(
            &client,
            "POST /v1/graphql\n{\"query\":\"{ Get { Article { properties _additional { id } } } }\"}",
        )
        .await
        .unwrap();
        assert_eq!(
            first_row(&graphql),
            json!({"properties":{"title":"business"},"id":"system"}).as_object().unwrap().clone()
        );
        let request = request_rx.await.unwrap();
        assert!(request.starts_with("POST /v1/graphql HTTP/1.1\r\n"));
        assert_eq!(
            serde_json::from_str::<Value>(request.split("\r\n\r\n").nth(1).unwrap()).unwrap(),
            json!({"query":"{ Get { Article { properties _additional { id } } } }"})
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn chroma_query_and_direct_documents_preserve_metadata_conflicts() {
        let body = json!({"ids":["a"],"documents":["body"],"metadatas":[{"id":"business","payload":{"x":1}}]});
        let (url, request_rx, server) = spawn_recording_json_response_server(body.clone()).await;
        let client = VectorClient::new(VectorDbKind::ChromaDb, &url, None, None, false, Duration::from_secs(1));
        let result = execute_rest_query(&client, "docs").await.unwrap();
        assert_eq!(
            first_row(&result),
            json!({"id":"a","document":"body","metadata":{"id":"business","payload":{"x":1}}})
                .as_object()
                .unwrap()
                .clone()
        );
        assert!(request_rx.await.unwrap().starts_with(
            "POST /api/v2/tenants/default_tenant/databases/default_database/collections/docs/get HTTP/1.1\r\n"
        ));
        server.await.unwrap();

        let (url, request_rx, server) = spawn_recording_json_response_server(body).await;
        let client = VectorClient::new(VectorDbKind::ChromaDb, &url, None, None, false, Duration::from_secs(1));
        let docs = find_documents(&client, "", "docs", 0, 10).await.unwrap();
        assert_eq!(
            docs.documents,
            vec![json!({"id":"a","document":"body","metadata":{"id":"business","payload":{"x":1}}})]
        );
        assert!(request_rx.await.unwrap().starts_with(
            "POST /api/v2/tenants/default_tenant/databases/default_database/collections/docs/get HTTP/1.1\r\n"
        ));
        server.await.unwrap();
    }

    async fn spawn_json_response_server(body: Value) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let body = body.to_string();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 2048];
            // Mock HTTP server only needs to drain the request before writing the canned response;
            // the byte count is irrelevant, so discard it explicitly to satisfy clippy::unused_io_amount.
            let _ = stream.read(&mut request).await.unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        (format!("http://{address}"), server)
    }

    async fn read_request(stream: &mut tokio::net::TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        loop {
            let mut chunk = [0_u8; 2048];
            let read = stream.read(&mut chunk).await.unwrap();
            if read == 0 {
                break;
            }
            request.extend_from_slice(&chunk[..read]);
            let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") else {
                continue;
            };
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then(|| value.trim().to_owned())
                })
                .and_then(|length| length.parse::<usize>().ok())
                .unwrap_or(0);
            if request.len() >= header_end + 4 + content_length {
                break;
            }
        }
        request
    }

    async fn spawn_recording_json_response_server(
        body: Value,
    ) -> (String, tokio::sync::oneshot::Receiver<String>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let body = body.to_string();
        let (request_tx, request_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            request_tx.send(String::from_utf8_lossy(&request).into_owned()).unwrap();
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        (format!("http://{address}"), request_rx, server)
    }

    #[test]
    fn detects_rest_queries_case_insensitively() {
        assert!(starts_with_http_method("post /collections/foo"));
        assert!(starts_with_http_method("GET /collections"));
        assert!(!starts_with_http_method("collection_name"));
    }

    #[test]
    fn handles_milvus_business_codes_returned_with_http_success() {
        assert_eq!(
            rest_query_result(
                VectorDbKind::Milvus,
                ResponseOrigin::Generic,
                200,
                json!({ "code": 1100, "message": "field kind does not exist" }),
                Instant::now()
            )
            .unwrap_err(),
            "Milvus error (code 1100): field kind does not exist"
        );
        assert!(rest_query_result(
            VectorDbKind::Milvus,
            ResponseOrigin::Generic,
            200,
            json!({ "code": 0 }),
            Instant::now()
        )
        .is_ok());
        assert!(rest_query_result(
            VectorDbKind::Milvus,
            ResponseOrigin::Generic,
            200,
            json!({ "code": 200, "data": ["kb_vectors"] }),
            Instant::now()
        )
        .is_ok());
        assert!(rest_query_result(
            VectorDbKind::Milvus,
            ResponseOrigin::Generic,
            200,
            json!({ "data": [] }),
            Instant::now()
        )
        .is_ok());
    }

    #[test]
    fn retains_json_encoded_milvus_payload_from_successful_rest_response() {
        let payload = r#"{"kind":"order", "count":2}"#;
        let result = rest_query_result(
            VectorDbKind::Milvus,
            ResponseOrigin::Generic,
            200,
            json!({ "code": 200, "data": [{ "id": 42, "payload": payload }] }),
            Instant::now(),
        )
        .unwrap();

        let payload_column =
            result.columns.iter().position(|column| column == "payload").expect("Milvus payload column");
        assert_eq!(result.rows[0][payload_column], json!(payload));
    }

    #[test]
    fn retains_milvus_payload_values_and_properties_without_flattening() {
        for payload in [json!({ "nested": { "value": 7 } }), Value::Null, json!([1, "two"]), json!(3), json!(true)] {
            let properties = json!({ "title": "schema field" });
            let result = rest_query_result(
                VectorDbKind::Milvus,
                ResponseOrigin::Generic,
                200,
                json!({
                    "code": 200,
                    "data": [{ "id": 42, "payload": payload, "properties": properties }]
                }),
                Instant::now(),
            )
            .unwrap();

            let payload_column =
                result.columns.iter().position(|column| column == "payload").expect("Milvus payload column");
            let properties_column =
                result.columns.iter().position(|column| column == "properties").expect("Milvus properties column");
            assert_eq!(result.rows[0][payload_column], payload);
            assert_eq!(result.rows[0][properties_column], properties);
            assert!(!result.columns.contains(&"nested".to_string()));
            assert!(!result.columns.contains(&"title".to_string()));
        }
    }

    async fn milvus_server(replies: Vec<(u16, Value)>) -> (VectorClient, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut requests = Vec::new();
            for (status, body) in replies {
                let (mut stream, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
                requests.push(String::from_utf8(read_request(&mut stream).await).unwrap());
                let body = body.to_string();
                let response=format!("HTTP/1.1 {status} test\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",body.len());
                stream.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (
            VectorClient::new(VectorDbKind::Milvus, &url, None, None, false, Duration::from_secs(2))
                .with_database(Some("db 1")),
            server,
        )
    }

    #[tokio::test]
    async fn milvus_404_negotiates_v1_for_this_connection_and_all_generated_reads() {
        let collections = json!({"code":200,"data":["orders"]});
        let detail_response = json!({"code":200,"data":{"fields":[{"name":"id","type":"Int64","primaryKey":true},{"name":"emb","type":"FloatVector(128)"}]}});
        let (client, server) = milvus_server(vec![
            (404, json!({})),
            (200, collections.clone()),
            (200, collections),
            (200, detail_response.clone()),
            (200, detail_response.clone()),
            (200, json!({"code":200,"data":[{"id":42}]})),
            (200, detail_response),
        ])
        .await;
        let clone = client.clone();
        test_connection(&client, Duration::from_secs(3)).await.unwrap();
        assert_eq!(super::list_databases(&clone).await.unwrap(), vec!["db 1"]);
        assert_eq!(super::list_collections(&clone).await.unwrap()[0].name, "orders");
        let detail = super::get_milvus_collection_detail(&client, "", "orders").await.unwrap();
        assert_eq!(detail.dimension, Some(128));
        assert!(detail.milvus_schema.unwrap().fields[0].primary_key);
        let page = find_documents(&clone, "", "orders", 7, 5).await.unwrap();
        assert_eq!(page.documents, vec![json!({"id":42})]);
        assert!(super::drop_collection(&clone, "db 1", "orders").await.unwrap_err().contains("v2 REST API"));
        let default_path = default_collection_query(&client, "orders").await.unwrap().build().unwrap();
        let requests = server.await.unwrap();
        assert!(requests[0].starts_with("POST /v2/vectordb/collections/list "));
        for request in &requests[1..3] {
            assert!(request.starts_with("GET /v1/vector/collections?dbName=db+1 "));
        }
        assert!(requests[3].starts_with("GET /v1/vector/collections/describe?dbName=db+1&collectionName=orders "));
        assert_eq!(requests[3].lines().next(), requests[4].lines().next());
        assert!(requests[5].starts_with("POST /v1/vector/query "));
        let body: Value = serde_json::from_str(requests[5].split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["dbName"], "db 1");
        assert_eq!(body["filter"], "id == 0 or id != 0");
        assert_eq!(body["offset"], 7);
        assert_eq!(body["limit"], 5);
        assert_eq!(default_path.url().path(), "/v1/vector/query");
        let other =
            VectorClient::new(VectorDbKind::Milvus, &client.base_url, None, None, false, Duration::from_secs(1));
        assert_eq!(other.milvus_query_path(), "/v2/vectordb/entities/query");
    }

    #[tokio::test]
    async fn milvus_v1_routes_explicit_browser_queries_and_rejects_v2_mutations() {
        let (client, server) = milvus_server(vec![
            (200, json!({"code":200,"data":{"fields":[{"name":"key","type":"VarChar(32)","primaryKey":true}]}})),
            (200, json!({"code":200,"data":[]})),
            (200, json!({"code":200,"data":[]})),
        ])
        .await;
        client.milvus_v1.store(true, std::sync::atomic::Ordering::Relaxed);
        for (option, value) in [("partitionNames", json!(["archive"])), ("consistencyLevel", json!("Strong"))] {
            let mut body = json!({"dbName":"other","collectionName":"orders","filter":"key == \"abc\"","limit":7});
            body[option] = value;
            let result = execute_rest_query(&client, &format!("POST /v2/vectordb/entities/query\n{body}")).await;
            let Err(error) = result else {
                panic!("unsupported v2 query option must be rejected before sending the request");
            };
            assert_eq!(error, format!("Milvus query option '{option}' requires the Milvus v2 REST API"));
        }
        for filter in ["", "key == \"abc\""] {
            let body = json!({"dbName":"other","collectionName":"orders","filter":filter,"limit":7});
            execute_rest_query(&client, &format!("POST /v2/vectordb/entities/query\n{body}")).await.unwrap();
        }
        for op in ["upsert", "delete", "search"] {
            let error =
                execute_rest_query(&client, &format!("POST /v2/vectordb/entities/{op}\n{{}}")).await.err().unwrap();
            assert!(error.contains("v2 REST API"));
        }
        let requests = server.await.unwrap();
        assert!(requests[0].starts_with("GET /v1/vector/collections/describe?dbName=other&collectionName=orders "));
        for (request, expected) in requests[1..].iter().zip(["key == \"\" or key != \"\"", "key == \"abc\""]) {
            assert!(request.starts_with("POST /v1/vector/query "));
            let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(body["filter"], expected);
            assert_eq!(body["limit"], 7);
        }
    }

    #[tokio::test]
    async fn milvus_v2_omitted_filter_uses_bounded_v1_browsing() {
        let description = json!({"code": 200, "data": {"fields": [
            {"name": "id", "type": "Int64", "primaryKey": true}
        ]}});
        let rows = json!({"code": 200, "data": [{"id": 42}]});
        let (client, server) =
            milvus_server(vec![(200, description.clone()), (200, rows.clone()), (200, description), (200, rows)]).await;
        client.milvus_v1.store(true, std::sync::atomic::Ordering::Relaxed);

        for limit in [Some(7), None] {
            let mut body = json!({"collectionName": "orders", "dbName": "db 1"});
            if let Some(limit) = limit {
                body["limit"] = json!(limit);
            }
            let result =
                execute_rest_query(&client, &format!("POST /v2/vectordb/entities/query\n{body}")).await.unwrap();
            assert_eq!(result.rows, vec![vec![json!(42)]]);
        }

        let requests = server.await.unwrap();
        for (request, limit) in requests.iter().skip(1).step_by(2).zip([7, 100]) {
            assert!(request.starts_with("POST /v1/vector/query "));
            let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(body["filter"], "id == 0 or id != 0");
            assert_eq!(body["limit"], limit);
        }
    }

    #[tokio::test]
    async fn milvus_rejects_failed_or_malformed_negotiation_without_switching_routes() {
        for replies in [
            vec![(401, json!({"message":"unauthorized"}))],
            vec![(404, json!({"code":800,"message":"invalid database"}))],
            vec![(404, json!({})), (200, json!({"code":200,"data":[null]}))],
            vec![(404, json!({})), (200, json!({"data":[]}))],
            vec![(404, json!({})), (200, json!({"code":800,"data":[]}))],
        ] {
            let (client, server) = milvus_server(replies).await;
            assert!(test_connection(&client, Duration::from_secs(3)).await.is_err());
            assert_eq!(client.milvus_query_path(), "/v2/vectordb/entities/query");
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn milvus_connection_test_accepts_rest_success_code() {
        let (url, server) = spawn_json_response_server(json!({
            "code": 200,
            "data": ["kb_vectors"]
        }))
        .await;
        let client = VectorClient::new(VectorDbKind::Milvus, &url, None, None, false, Duration::from_secs(1));

        test_connection(&client, Duration::from_secs(1)).await.unwrap();

        server.await.unwrap();
    }

    #[tokio::test]
    async fn milvus_connection_test_rejects_business_errors() {
        let (url, server) = spawn_json_response_server(json!({
            "code": 800,
            "message": "database not found[database=resume_test]"
        }))
        .await;
        let client = VectorClient::new(VectorDbKind::Milvus, &url, None, None, false, Duration::from_secs(1))
            .with_database(Some("resume_test"));

        let error = test_connection(&client, Duration::from_secs(1)).await.unwrap_err();

        assert_eq!(error, "Milvus error (code 800): database not found[database=resume_test]");
        server.await.unwrap();
    }

    #[test]
    fn milvus_connection_test_uses_configured_database() {
        let client = VectorClient::new(
            VectorDbKind::Milvus,
            "http://localhost:19530",
            None,
            None,
            false,
            Duration::from_secs(1),
        )
        .with_database(Some(" resume_test "));
        let request = test_connection_request(&client).build().unwrap();
        let body = request.body().and_then(reqwest::Body::as_bytes).unwrap();

        assert_eq!(serde_json::from_slice::<Value>(body).unwrap(), json!({ "dbName": "resume_test" }));
    }

    #[test]
    fn milvus_connection_test_defaults_empty_database() {
        let client = VectorClient::new(
            VectorDbKind::Milvus,
            "http://localhost:19530",
            None,
            None,
            false,
            Duration::from_secs(1),
        )
        .with_database(Some("  "));
        let request = test_connection_request(&client).build().unwrap();
        let body = request.body().and_then(reqwest::Body::as_bytes).unwrap();

        assert_eq!(serde_json::from_slice::<Value>(body).unwrap(), json!({ "dbName": "default" }));
    }

    #[test]
    fn milvus_database_list_does_not_readd_deleted_configured_database() {
        assert_eq!(milvus_database_names(&json!({ "data": ["default"] }), "resume_test"), vec!["default".to_string()]);
        assert_eq!(
            milvus_database_names(&json!({ "data": ["resume_test"] }), "resume_test"),
            vec!["resume_test".to_string()]
        );
    }

    #[test]
    fn flattens_qdrant_payload_columns() {
        let result = json_to_query_result(
            VectorDbKind::Qdrant,
            ResponseOrigin::QdrantPointsObject,
            200,
            json!({"result":{"points":[{"id": 1, "score": 0.9, "payload": {"title": "hello"}}]}}),
            Instant::now(),
        );
        assert!(result.columns.contains(&"id".to_string()));
        assert!(result.columns.contains(&"score".to_string()));
        assert!(result.columns.contains(&"title".to_string()));
        assert!(!result.columns.contains(&"payload".to_string()));
    }

    #[test]
    fn extracts_weaviate_schema_class_names() {
        let names = weaviate_collection_names_from_schema(&json!({
            "classes": [
                { "class": "Article" },
                { "class": "Product" }
            ]
        }));
        assert_eq!(names, vec!["Article".to_string(), "Product".to_string()]);
    }

    #[test]
    fn extracts_weaviate_vector_dimension_from_first_object() {
        let vector = vec![0.0; 1024];
        let body = json!({
            "data": {
                "Get": {
                    "Article": [{ "_additional": { "vector": vector } }]
                }
            }
        });
        assert_eq!(weaviate_vector_dimension_from_graphql(&body, "Article"), Some(1024));
    }

    #[test]
    fn retains_milvus_fields_needed_for_schema_driven_upsert() {
        let fields = vec![
            json!({ "name": "doc_id", "type": "VarChar", "primaryKey": true, "autoId": true }),
            json!({ "fieldName": "embedding", "dataType": "FloatVector", "elementTypeParams": { "dim": "4" } }),
            json!({ "fieldName": "score", "dataType": "Double" }),
            json!({ "fieldName": "optional_note", "dataType": "VarChar", "nullable": true }),
            json!({ "fieldName": "status", "dataType": "VarChar", "defaultValue": "new" }),
            json!({ "fieldName": "bm25", "dataType": "SparseFloatVector", "isFunctionOutput": true }),
        ];

        let schema = milvus_collection_schema(&fields);
        assert_eq!(schema.fields.len(), 6);
        let primary_key = schema.fields.iter().find(|field| field.name == "doc_id").unwrap();
        assert!(primary_key.primary_key);
        assert!(primary_key.auto_id);
        let vector = schema.fields.iter().find(|field| field.name == "embedding").unwrap();
        assert_eq!(vector.dimension, Some(4));
        assert_eq!(vector.data_type, "FloatVector");
        assert!(schema.fields.iter().find(|field| field.name == "optional_note").unwrap().nullable);
        assert!(schema.fields.iter().find(|field| field.name == "status").unwrap().has_default_value);
        assert!(schema.fields.iter().find(|field| field.name == "bm25").unwrap().is_function_output);
    }

    #[test]
    fn extracts_milvus_schema_from_describe_response() {
        let body = json!({
            "data": {
                "fields": [
                    { "fieldName": "id", "dataType": "Int64" },
                    {
                        "fieldName": "embedding",
                        "dataType": "FloatVector",
                        "elementTypeParams": { "dim": "4" }
                    }
                ]
            }
        });

        let schema = milvus_collection_schema(
            body.pointer("/data/fields").and_then(Value::as_array).expect("Milvus schema fields"),
        );
        assert_eq!(schema.fields[1].name, "embedding");
        assert_eq!(schema.fields[1].dimension, Some(4));
    }

    #[test]
    fn accepts_existing_milvus_describe_fields() {
        let body = json!({
            "data": {
                "fields": [{
                    "name": "embedding",
                    "type": 101,
                    "params": [{ "key": "dim", "value": "4" }]
                }]
            }
        });
        let schema = milvus_collection_schema(
            body.pointer("/data/fields").and_then(Value::as_array).expect("Milvus schema fields"),
        );
        assert_eq!(schema.fields[0].data_type, "FloatVector");
        assert_eq!(schema.fields[0].dimension, Some(4));
    }

    #[test]
    fn serializes_milvus_schema_for_the_frontend() {
        let info = CollectionInfo {
            name: "documents".to_string(),
            id: "documents".to_string(),
            milvus_schema: Some(milvus_collection_schema(&[json!({
                "fieldName": "embedding",
                "dataType": "FloatVector",
                "elementTypeParams": { "dim": 3 },
                "isPrimaryKey": true
            })])),
            ..Default::default()
        };
        let value = serde_json::to_value(info).unwrap();
        assert_eq!(value.pointer("/milvusSchema/fields/0/dataType"), Some(&json!("FloatVector")));
        assert_eq!(value.pointer("/milvusSchema/fields/0/dimension"), Some(&json!(3)));
        assert_eq!(value.pointer("/milvusSchema/fields/0/primaryKey"), Some(&json!(true)));
    }

    #[test]
    fn leaves_weaviate_dimension_unknown_for_empty_collections() {
        let body = json!({ "data": { "Get": { "Article": [] } } });
        assert_eq!(weaviate_vector_dimension_from_graphql(&body, "Article"), None);
    }

    #[test]
    fn flattens_weaviate_properties_columns() {
        let result = json_to_query_result(
            VectorDbKind::Weaviate,
            ResponseOrigin::WeaviateRestObjects,
            200,
            json!({"objects":[{"id": "abc", "class": "Article", "properties": {"title": "hello"}}]}),
            Instant::now(),
        );
        assert!(result.columns.contains(&"id".to_string()));
        assert!(result.columns.contains(&"class".to_string()));
        assert!(result.columns.contains(&"title".to_string()));
        assert!(!result.columns.contains(&"properties".to_string()));
    }

    #[test]
    fn only_confirmed_wrappers_flatten_once() {
        let qdrant = json_to_query_result(
            VectorDbKind::Qdrant,
            ResponseOrigin::QdrantPointsList,
            200,
            json!({"result":[{"id":1,"payload":{"properties":{"x":2}}}]}),
            Instant::now(),
        );
        assert_eq!(first_row(&qdrant), json!({"id":1,"properties":{"x":2}}).as_object().unwrap().clone());

        let weaviate = json_to_query_result(
            VectorDbKind::Weaviate,
            ResponseOrigin::WeaviateRestObjects,
            200,
            json!({"objects":[{"id":"a","properties":{"payload":{"x":2}}}]}),
            Instant::now(),
        );
        assert_eq!(first_row(&weaviate), json!({"id":"a","payload":{"x":2}}).as_object().unwrap().clone());
    }

    #[test]
    fn uses_bearer_auth_for_weaviate_tokens_even_with_username() {
        assert_eq!(
            vector_auth(VectorDbKind::Weaviate, Some("user"), Some("token")),
            Some(VectorAuth::Bearer("token".to_string()))
        );
    }

    #[test]
    fn chroma_db_uses_x_chroma_token_header() {
        assert_eq!(
            vector_auth(VectorDbKind::ChromaDb, None, Some("my-key")),
            Some(VectorAuth::ChromaToken("my-key".to_string()))
        );
    }

    #[test]
    fn chroma_db_no_auth_when_no_password() {
        assert_eq!(vector_auth(VectorDbKind::ChromaDb, None, None), None);
    }

    #[tokio::test]
    async fn chroma_cloud_connection_test_uses_configured_namespace_and_token() {
        let (url, request_rx, server) = spawn_recording_json_response_server(json!([])).await;
        let client = VectorClient::new(
            VectorDbKind::ChromaDb,
            &url,
            Some("tenant /eu"),
            Some("cloud-api-key"),
            false,
            Duration::from_secs(1),
        )
        .with_database(Some("support/kb"));

        test_connection(&client, Duration::from_secs(1)).await.unwrap();
        let request = request_rx.await.unwrap();

        assert!(
            request.starts_with("GET /api/v2/tenants/tenant%20%2Feu/databases/support%2Fkb/collections HTTP/1.1\r\n")
        );
        assert!(request.to_ascii_lowercase().contains("\r\nx-chroma-token: cloud-api-key\r\n"));
        server.await.unwrap();
    }

    #[test]
    fn chroma_local_connection_test_keeps_default_namespace() {
        let client = VectorClient::new(
            VectorDbKind::ChromaDb,
            "http://localhost:8000",
            None,
            None,
            false,
            Duration::from_secs(1),
        );

        let request = test_connection_request(&client).build().unwrap();

        assert_eq!(
            request.url().as_str(),
            "http://localhost:8000/api/v2/tenants/default_tenant/databases/default_database/collections"
        );
        assert!(request.headers().get("x-chroma-token").is_none());
    }

    #[tokio::test]
    async fn milvus_rename_collection_uses_v2_api_and_expected_names() {
        let (url, request_rx, server) = spawn_recording_json_response_server(json!({ "code": 0 })).await;
        let client = VectorClient::new(VectorDbKind::Milvus, &url, None, None, false, Duration::from_secs(1));

        rename_collection(&client, "analytics", "events", "events_archive").await.unwrap();
        let request = request_rx.await.unwrap();

        assert!(request.starts_with("POST /v2/vectordb/collections/rename HTTP/1.1\r\n"));
        let request_body: Value = serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(
            request_body,
            json!({
                "dbName": "analytics",
                "collectionName": "events",
                "newCollectionName": "events_archive",
            })
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn milvus_collection_rename_rejects_invalid_targets_before_sending() {
        let client =
            VectorClient::new(VectorDbKind::Milvus, "http://127.0.0.1:1", None, None, false, Duration::from_secs(1));

        assert!(rename_collection(&client, "default", "events", "events").await.unwrap_err().contains("differ"));
        assert!(rename_collection(&client, "default", "events", "").await.unwrap_err().contains("must not be empty"));
    }

    #[tokio::test]
    async fn chroma_collection_paths_encode_every_dynamic_segment() {
        let client = VectorClient::new(
            VectorDbKind::ChromaDb,
            "https://api.trychroma.com",
            Some("tenant /eu"),
            None,
            false,
            Duration::from_secs(1),
        )
        .with_database(Some("support/kb"));

        assert_eq!(
            client.chroma_collection_path("collection/id", Some("get/by-id")),
            "/api/v2/tenants/tenant%20%2Feu/databases/support%2Fkb/collections/collection%2Fid/get%2Fby-id"
        );
        assert_eq!(
            default_collection_query(&client, "collection/id").await.unwrap().build().unwrap().url().path(),
            "/api/v2/tenants/tenant%20%2Feu/databases/support%2Fkb/collections/collection%2Fid/get"
        );
    }

    #[test]
    fn parses_chroma_collection_list() {
        let body = json!([
            {"id": "uuid-123", "name": "my_collection", "dimension": 384},
            {"id": "uuid-456", "name": "other", "dimension": 768}
        ]);
        let infos: Vec<CollectionInfo> = body
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| {
                let name = item.get("name").and_then(|v| v.as_str())?;
                let id = item.get("id").and_then(|v| v.as_str())?;
                Some(CollectionInfo { name: name.to_string(), id: id.to_string(), ..Default::default() })
            })
            .collect();
        assert_eq!(infos.len(), 2);
        assert_eq!(infos[0].name, "my_collection");
        assert_eq!(infos[0].id, "uuid-123");
        assert_eq!(infos[1].name, "other");
        assert_eq!(infos[1].id, "uuid-456");
    }

    #[test]
    fn converts_chroma_column_major_to_rows() {
        let body = json!({
            "ids": ["id1", "id2"],
            "documents": ["hello world", "test doc"],
            "metadatas": [{"source": "test"}, {"source": "demo"}]
        });
        let rows = chroma_get_response_to_rows(&body);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], json!("id1"));
        assert_eq!(rows[0]["document"], json!("hello world"));
        assert_eq!(rows[0]["source"], json!("test"));
        assert_eq!(rows[1]["id"], json!("id2"));
        assert_eq!(rows[1]["source"], json!("demo"));
    }
}
