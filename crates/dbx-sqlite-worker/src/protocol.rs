use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkerRequest {
    pub id: u64,
    #[serde(flatten)]
    pub op: WorkerOp,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WorkerOp {
    Open { path: String },
    Query { sql: String, max_rows: Option<usize> },
    Backup { dest: String },
    Restore { src: String },
    Ping,
    Close,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkerResponse {
    pub id: u64,
    #[serde(flatten)]
    pub body: WorkerBody,
}

/// Largest BLOB whose bytes one cell may retain as hex.
pub const MAX_SQLITE_BLOB_LOCATOR_BYTES: usize = 512 * 1024;
/// Encoded locator data one result may carry in total, JSON keys and indices included.
pub const MAX_SQLITE_BLOB_LOCATOR_TOTAL_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SqliteBlobDisplay {
    Hex,
    Utf8,
    Truncated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SqliteBlobCell {
    pub row_index: usize,
    pub column_index: usize,
    /// Absent when the bytes are unavailable or exceed the per-cell or result limit.
    pub hex: Option<String>,
    /// Older workers omit this field even when their preview is truncated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<SqliteBlobDisplay>,
}

/// Result-wide budget for BLOB locators. Hex is kept while the budget lasts, then
/// cells become null markers that still say "this is a BLOB"; once even markers do
/// not fit every cell is dropped so a partial list is never mistaken for a complete one.
pub struct SqliteBlobLocatorBudget {
    remaining: usize,
    exhausted: bool,
}

impl Default for SqliteBlobLocatorBudget {
    fn default() -> Self {
        Self { remaining: MAX_SQLITE_BLOB_LOCATOR_TOTAL_BYTES - 2, exhausted: false }
    }
}

impl SqliteBlobLocatorBudget {
    /// Reserve space for both indices, an empty locator and its display format.
    pub fn admit(
        &mut self,
        row_index: usize,
        column_index: usize,
        bytes: Option<&[u8]>,
        display: Option<SqliteBlobDisplay>,
        encode: impl FnOnce(&[u8]) -> String,
    ) -> Option<SqliteBlobCell> {
        const ENTRY_BYTES: usize = 104;
        // Keep room for a marker per row of a default 10,000-row result even
        // when the first few rows carry large, non-key BLOBs.
        const MARKER_RESERVE: usize = 10_000 * ENTRY_BYTES;
        if self.remaining < ENTRY_BYTES {
            self.exhausted = true;
            return None;
        }
        self.remaining -= ENTRY_BYTES;
        let hex_limit = MAX_SQLITE_BLOB_LOCATOR_BYTES.min(self.remaining.saturating_sub(MARKER_RESERVE) / 2);
        let hex = bytes.filter(|bytes| bytes.len() <= hex_limit).map(|bytes| {
            self.remaining -= 2 * bytes.len();
            encode(bytes)
        });
        let display = hex.is_none().then_some(display).flatten();
        Some(SqliteBlobCell { row_index, column_index, hex, display })
    }

    /// True once locators were abandoned; the result must then carry no list at all.
    pub fn exhausted(&self) -> bool {
        self.exhausted
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum WorkerBody {
    // Untagged variants are tried in order. `Ok` accepts any object because all of
    // its fields are optional, so `Err` must come first or error payloads decode as success.
    Err {
        error: String,
    },
    Ok {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        columns: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        column_types: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<Vec<Vec<serde_json::Value>>>,
        /// Missing from workers that predate BLOB locators or when the result's
        /// locator budget ran out; an empty list confirms the result held no BLOBs.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blob_cells: Option<Vec<SqliteBlobCell>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        affected_rows: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        truncated: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pong: Option<bool>,
    },
}

impl WorkerBody {
    pub fn ok() -> Self {
        Self::Ok {
            columns: None,
            column_types: None,
            rows: None,
            blob_cells: None,
            affected_rows: None,
            truncated: None,
            pong: None,
        }
    }

    pub fn pong() -> Self {
        Self::Ok {
            columns: None,
            column_types: None,
            rows: None,
            blob_cells: None,
            affected_rows: None,
            truncated: None,
            pong: Some(true),
        }
    }

    pub fn query(
        columns: Vec<String>,
        column_types: Vec<String>,
        rows: Vec<Vec<serde_json::Value>>,
        blob_cells: Option<Vec<SqliteBlobCell>>,
        affected_rows: u64,
        truncated: bool,
    ) -> Self {
        Self::Ok {
            columns: Some(columns),
            column_types: if column_types.iter().any(|ty| !ty.is_empty()) { Some(column_types) } else { None },
            rows: Some(rows),
            blob_cells,
            affected_rows: Some(affected_rows),
            truncated: Some(truncated),
            pong: None,
        }
    }

    pub fn err(error: impl Into<String>) -> Self {
        Self::Err { error: error.into() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_roundtrip() {
        let request = WorkerRequest { id: 7, op: WorkerOp::Query { sql: "SELECT 1".into(), max_rows: Some(10) } };
        let encoded = serde_json::to_string(&request).unwrap();
        assert!(encoded.contains("\"op\":\"query\""));
        let decoded: WorkerRequest = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, request);
    }

    #[test]
    fn response_roundtrip_keeps_errors_distinct_from_success() {
        for body in [
            WorkerBody::err("no such table: t"),
            WorkerBody::ok(),
            WorkerBody::query(
                vec!["id".into()],
                Vec::new(),
                vec![vec![serde_json::json!(1)]],
                Some(Vec::new()),
                0,
                false,
            ),
            WorkerBody::query(
                vec!["bin".into()],
                Vec::new(),
                vec![vec![serde_json::json!("0x00")]],
                Some(vec![SqliteBlobCell { row_index: 0, column_index: 0, hex: Some("00".into()), display: None }]),
                0,
                false,
            ),
        ] {
            let encoded = serde_json::to_string(&WorkerResponse { id: 7, body: body.clone() }).unwrap();
            let decoded: WorkerResponse = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded.body, body, "{encoded}");
        }
    }

    #[test]
    fn blob_cells_separate_old_payloads_from_blob_free_results() {
        let decode = |body: &str| {
            let response: WorkerResponse = serde_json::from_str(&format!(r#"{{"id":7,{body}}}"#)).unwrap();
            match response.body {
                WorkerBody::Ok { blob_cells, .. } => blob_cells,
                other => panic!("{other:?}"),
            }
        };
        let rows = r#""columns":["id"],"rows":[[1]],"#;
        let tail = r#""affected_rows":0,"truncated":false"#;
        assert_eq!(decode(&format!(r#"{rows}{tail}"#)), None);
        assert_eq!(decode(&format!(r#"{rows}"blob_cells":[],{tail}"#)), Some(Vec::new()));
        let marker = r#""blob_cells":[{"row_index":0,"column_index":0,"hex":null}]"#;
        let cell = SqliteBlobCell { row_index: 0, column_index: 0, hex: None, display: None };
        assert_eq!(decode(&format!(r#"{rows}{marker},{tail}"#)), Some(vec![cell]));
    }

    #[test]
    fn new_workers_always_send_blob_cells_for_query_results() {
        let body = WorkerBody::query(vec!["id".into()], Vec::new(), Vec::new(), Some(Vec::new()), 0, false);
        let encoded = serde_json::to_string(&WorkerResponse { id: 7, body }).unwrap();
        assert!(encoded.contains(r#""blob_cells":[]"#), "{encoded}");

        let encoded = serde_json::to_string(&WorkerResponse { id: 7, body: WorkerBody::ok() }).unwrap();
        assert!(!encoded.contains("blob_cells"), "{encoded}");
    }
}
