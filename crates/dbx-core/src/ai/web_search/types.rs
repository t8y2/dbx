use serde::{Deserialize, Serialize};

/// Built-in search providers. Only `Tavily` is implemented in the first phase;
/// the remaining variants keep configuration forward-compatible. Wire names are
/// pinned to match the TypeScript `WebSearchProviderKind` union.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebSearchProviderKind {
    #[default]
    Tavily,
    #[serde(rename = "exa_mcp")]
    ExaMcp,
    #[serde(rename = "deepseek")]
    DeepSeek,
    #[serde(rename = "searxng")]
    SearXng,
}

/// Only the parameters every provider supports. Provider-specific switches are
/// deliberately absent so the tool schema stays model- and vendor-agnostic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub query: String,
    pub max_results: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    pub provider: WebSearchProviderKind,
    pub results: Vec<SearchResult>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    pub url: String,
    pub max_chars: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResponse {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCapabilities {
    pub search: bool,
    pub fetch: bool,
    pub max_results: usize,
}

impl Default for SearchCapabilities {
    fn default() -> Self {
        Self { search: true, fetch: false, max_results: 10 }
    }
}

/// Truncates `text` to at most `max_chars` Unicode scalar values without
/// splitting a multi-byte character. Returns the truncated text and whether
/// anything was dropped.
pub fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut count = 0usize;
    for (byte_index, _) in text.char_indices() {
        if count == max_chars {
            return (text[..byte_index].to_string(), true);
        }
        count += 1;
    }
    (text.to_string(), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_kind_wire_names_match_typescript_union() {
        let cases = [
            (WebSearchProviderKind::Tavily, "\"tavily\""),
            (WebSearchProviderKind::ExaMcp, "\"exa_mcp\""),
            (WebSearchProviderKind::DeepSeek, "\"deepseek\""),
            (WebSearchProviderKind::SearXng, "\"searxng\""),
        ];
        for (kind, json) in cases {
            assert_eq!(serde_json::to_string(&kind).unwrap(), json);
            let parsed: WebSearchProviderKind = serde_json::from_str(json).unwrap();
            assert_eq!(parsed, kind);
        }
    }
}
