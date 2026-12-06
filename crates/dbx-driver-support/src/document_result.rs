use serde::{Deserialize, Serialize};

/// Common result shape returned by document-store queries.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DocumentQueryResult {
    pub documents: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_documents: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mongo_write_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extended_documents: Option<Vec<serde_json::Value>>,
    pub total: u64,
    // Older document stores always return an exact total. Keep that wire shape
    // unchanged and only send the flag when Elasticsearch reports a lower bound.
    #[serde(default = "default_total_is_exact", skip_serializing_if = "is_true")]
    pub total_is_exact: bool,
    /// Opaque document-store cursor for APIs such as DynamoDB that do not
    /// support offset pagination.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

fn default_total_is_exact() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

#[cfg(test)]
mod tests {
    use super::DocumentQueryResult;

    #[test]
    fn exact_results_keep_the_existing_wire_shape() {
        let result = DocumentQueryResult {
            documents: Vec::new(),
            raw_documents: None,
            mongo_write_source: None,
            extended_documents: None,
            total: 1,
            total_is_exact: true,
            next_cursor: None,
        };

        let serialized = serde_json::to_value(result).unwrap();
        assert!(serialized.get("total_is_exact").is_none());

        let deserialized: DocumentQueryResult = serde_json::from_value(serde_json::json!({
            "documents": [],
            "total": 1,
        }))
        .unwrap();
        assert!(deserialized.total_is_exact);
    }

    #[test]
    fn inexact_results_preserve_the_explicit_flag() {
        let deserialized: DocumentQueryResult = serde_json::from_value(serde_json::json!({
            "documents": [],
            "total": 10_000_000,
            "total_is_exact": false,
        }))
        .unwrap();
        assert!(!deserialized.total_is_exact);

        let serialized = serde_json::to_value(deserialized).unwrap();
        assert_eq!(serialized.get("total_is_exact"), Some(&serde_json::json!(false)));
    }
}
