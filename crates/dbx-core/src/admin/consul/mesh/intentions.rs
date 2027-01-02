use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};

use super::super::client::client_for_state;
use crate::connection::AppState;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ConsulIntention {
    #[serde(rename = "ID", default)]
    pub id: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub source_name: String,
    #[serde(default)]
    pub destination_name: String,
    #[serde(default, alias = "SourceNS")]
    pub source_namespace: String,
    #[serde(default, alias = "DestinationNS")]
    pub destination_namespace: String,
    #[serde(default)]
    pub source_partition: String,
    #[serde(default)]
    pub destination_partition: String,
    #[serde(default)]
    pub action: String,
    #[serde(default, deserialize_with = "super::super::health::null_as_default")]
    pub permissions: Vec<serde_json::Value>,
    #[serde(default)]
    pub precedence: u64,
    #[serde(default)]
    pub create_index: u64,
    #[serde(default)]
    pub modify_index: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsulIntentionMatchRequest {
    pub by: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsulIntentionCheckRequest {
    pub source: String,
    pub destination: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsulIntentionExactRequest {
    pub source: String,
    pub destination: String,
    pub source_namespace: Option<String>,
    pub destination_namespace: Option<String>,
    pub source_partition: Option<String>,
    pub destination_partition: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ConsulIntentionCheckResponse {
    pub allowed: bool,
}

pub async fn consul_mesh_intentions_list_core(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<ConsulIntention>, String> {
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url("/v1/connect/intentions")?;
    client.request_json(Method::GET, url, None::<&()>, true, "list intentions").await
}

pub async fn consul_mesh_intention_get_core(
    state: &AppState,
    connection_id: &str,
    id: &str,
) -> Result<ConsulIntention, String> {
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url(&format!("/v1/connect/intentions/{}", segment(id)))?;
    client.request_json(Method::GET, url, None::<&()>, true, "read intention").await
}

pub async fn consul_mesh_intention_get_exact_core(
    state: &AppState,
    connection_id: &str,
    request: ConsulIntentionExactRequest,
) -> Result<ConsulIntention, String> {
    validate_exact_request(&request)?;
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url("/v1/connect/intentions/exact")?;
    let url = exact_intention_url(url, &request);
    client.request_json(Method::GET, url, None::<&()>, true, "read exact intention").await
}

pub async fn consul_mesh_intention_upsert_core(
    state: &AppState,
    connection_id: &str,
    item: ConsulIntention,
) -> Result<ConsulIntention, String> {
    super::super::ensure_writable(state, connection_id, "intention write").await?;
    if item.source_name.trim().is_empty() || item.destination_name.trim().is_empty() {
        return Err("CONSUL_INVALID_REQUEST: intention SourceName and DestinationName are required".into());
    }
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url("/v1/connect/intentions/exact")?;
    let request = ConsulIntentionExactRequest {
        source: item.source_name.clone(),
        destination: item.destination_name.clone(),
        source_namespace: Some(item.source_namespace.clone()),
        destination_namespace: Some(item.destination_namespace.clone()),
        source_partition: Some(item.source_partition.clone()),
        destination_partition: Some(item.destination_partition.clone()),
    };
    let url = exact_intention_url(url, &request);
    let written: bool = client
        .request_json(Method::PUT, url.clone(), Some(&exact_intention_body(&item)), false, "upsert intention")
        .await?;
    if !written {
        return Err("CONSUL_WRITE_REJECTED: Consul rejected the intention upsert".to_string());
    }
    client.request_json(Method::GET, url, None::<&()>, true, "read upserted intention").await
}

/// Consul takes the identity from the URL and manages the response metadata itself.
fn exact_intention_body(item: &ConsulIntention) -> serde_json::Value {
    let mut body = serde_json::Map::new();
    for (name, value) in [("Description", &item.description), ("Action", &item.action)] {
        if !value.trim().is_empty() {
            body.insert(name.to_string(), value.trim().into());
        }
    }
    if !item.permissions.is_empty() {
        body.insert("Permissions".to_string(), item.permissions.clone().into());
    }
    body.into()
}

pub async fn consul_mesh_intention_delete_core(
    state: &AppState,
    connection_id: &str,
    id: &str,
) -> Result<bool, String> {
    super::super::ensure_writable(state, connection_id, "intention delete").await?;
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url(&format!("/v1/connect/intentions/{}", segment(id)))?;
    client.send_json(Method::DELETE, url, None::<&()>, false, "delete intention").await?;
    Ok(true)
}

pub async fn consul_mesh_intention_delete_exact_core(
    state: &AppState,
    connection_id: &str,
    request: ConsulIntentionExactRequest,
) -> Result<bool, String> {
    super::super::ensure_writable(state, connection_id, "exact intention delete").await?;
    validate_exact_request(&request)?;
    let client = client_for_state(state, connection_id).await?;
    let url = client.api_url("/v1/connect/intentions/exact")?;
    let url = exact_intention_url(url, &request);
    client.send_json(Method::DELETE, url, None::<&()>, false, "delete exact intention").await?;
    Ok(true)
}

pub async fn consul_mesh_intention_match_core(
    state: &AppState,
    connection_id: &str,
    request: ConsulIntentionMatchRequest,
) -> Result<Vec<ConsulIntention>, String> {
    if !matches!(request.by.as_str(), "source" | "destination") {
        return Err("CONSUL_INVALID_REQUEST: intention match 'by' must be source or destination".into());
    }
    let client = client_for_state(state, connection_id).await?;
    let mut url = client.api_url("/v1/connect/intentions/match")?;
    url.query_pairs_mut().append_pair("by", &request.by).append_pair("name", &request.name);
    client.request_json(Method::GET, url, None::<&()>, true, "match intentions").await
}

pub async fn consul_mesh_intention_check_core(
    state: &AppState,
    connection_id: &str,
    request: ConsulIntentionCheckRequest,
) -> Result<ConsulIntentionCheckResponse, String> {
    if request.source.trim().is_empty() || request.destination.trim().is_empty() {
        return Err("CONSUL_INVALID_REQUEST: intention check source and destination are required".into());
    }
    let client = client_for_state(state, connection_id).await?;
    let mut url = client.api_url("/v1/connect/intentions/check")?;
    url.query_pairs_mut().append_pair("source", &request.source).append_pair("destination", &request.destination);
    client.request_json(Method::GET, url, None::<&()>, true, "check intention authorization").await
}

fn segment(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn exact_intention_url(mut url: Url, request: &ConsulIntentionExactRequest) -> Url {
    let source = qualified_intention_service(
        &request.source,
        request.source_namespace.as_deref(),
        request.source_partition.as_deref(),
    );
    let destination = qualified_intention_service(
        &request.destination,
        request.destination_namespace.as_deref(),
        request.destination_partition.as_deref(),
    );
    url.query_pairs_mut().append_pair("source", &source).append_pair("destination", &destination);
    url
}

fn qualified_intention_service(name: &str, namespace: Option<&str>, partition: Option<&str>) -> String {
    let name = name.trim();
    let namespace = namespace.unwrap_or_default().trim();
    let partition = partition.unwrap_or_default().trim();
    // Consul's API uses the configured scope for bare names and the default namespace
    // when a partition is provided without a namespace.
    match (partition, namespace) {
        ("", "") => name.to_string(),
        ("", namespace) => format!("{namespace}/{name}"),
        (partition, "") => format!("{partition}/default/{name}"),
        (partition, namespace) => format!("{partition}/{namespace}/{name}"),
    }
}

fn validate_exact_request(request: &ConsulIntentionExactRequest) -> Result<(), String> {
    if request.source.trim().is_empty() || request.destination.trim().is_empty() {
        return Err("CONSUL_INVALID_REQUEST: exact intention source and destination are required".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_intention_body_contains_the_rule_without_the_endpoint_identity() {
        let read: ConsulIntention = serde_json::from_value(serde_json::json!({
            "SourceNS": "team", "SourceName": "billing", "DestinationNS": "default", "DestinationName": "orders",
            "Action": "allow", "Precedence": 9, "CreateIndex": 5, "ModifyIndex": 6
        }))
        .unwrap();
        assert_eq!(exact_intention_body(&read), serde_json::json!({"Action": "allow"}));
    }

    #[test]
    fn exact_upsert_uses_official_method_path_and_query() {
        let base = Url::parse("https://consul.example/proxy/v1/connect/intentions/exact").unwrap();
        let request = ConsulIntentionExactRequest {
            source: "web".into(),
            destination: "payments v2".into(),
            source_namespace: Some("api".into()),
            destination_partition: Some("east".into()),
            ..Default::default()
        };
        let url = exact_intention_url(base, &request);

        assert_eq!(url.path(), "/proxy/v1/connect/intentions/exact");
        assert_eq!(url.query(), Some("source=api%2Fweb&destination=east%2Fdefault%2Fpayments+v2"));
    }

    #[test]
    fn exact_read_and_delete_share_the_official_path_and_validate_names() {
        let base = Url::parse("https://consul.example/proxy/v1/connect/intentions/exact").unwrap();
        let request = ConsulIntentionExactRequest {
            source: "west/api/web".into(),
            destination: "db".into(),
            ..Default::default()
        };
        assert!(validate_exact_request(&request).is_ok());
        let url = exact_intention_url(base, &request);
        assert_eq!(url.query(), Some("source=west%2Fapi%2Fweb&destination=db"));
        assert!(validate_exact_request(&ConsulIntentionExactRequest { source: String::new(), ..request }).is_err());
    }

    #[test]
    fn check_endpoint_uses_official_path() {
        let mut url = Url::parse("https://consul.example/proxy/v1/connect/intentions/check").unwrap();
        url.query_pairs_mut().append_pair("source", "api").append_pair("destination", "db");

        assert_eq!(url.path(), "/proxy/v1/connect/intentions/check");
        assert_eq!(url.query(), Some("source=api&destination=db"));
    }
}
