//! HTTP helpers shared by the REST web search providers.

use crate::ai::web_search::error::WebSearchError;
use crate::ai::web_search::types::truncate_chars;

pub(crate) const MAX_ERROR_BODY_CHARS: usize = 300;
/// Success payloads are read up to this many bytes; anything larger is
/// rejected before parsing so a misbehaving upstream cannot force an unbounded
/// allocation ahead of the per-run char budget.
pub(crate) const MAX_SUCCESS_BODY_BYTES: usize = 2 * 1024 * 1024;
/// Error bodies only feed the short user-facing message; read just enough.
pub(crate) const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;

pub(crate) fn map_reqwest_error(error: reqwest::Error) -> WebSearchError {
    if error.is_timeout() {
        WebSearchError::Timeout
    } else {
        WebSearchError::NetworkError
    }
}

/// Reads at most `cap` bytes from `response`. Returns `Ok(None)` when the body
/// exceeds the cap (either by `Content-Length` or while streaming).
pub(crate) async fn read_body_capped(
    mut response: reqwest::Response,
    cap: usize,
) -> Result<Option<Vec<u8>>, WebSearchError> {
    if response.content_length().is_some_and(|length| length > cap as u64) {
        return Ok(None);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? {
        if body.len().saturating_add(chunk.len()) > cap {
            return Ok(None);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Some(body))
}

/// Reads an error body up to [`MAX_ERROR_BODY_BYTES`]; anything beyond the cap
/// is ignored so the reported message stays bounded.
pub(crate) async fn read_error_body(mut response: reqwest::Response) -> String {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(body.len());
                if remaining == 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                if body.len() >= MAX_ERROR_BODY_BYTES {
                    break;
                }
            }
            _ => break,
        }
    }
    String::from_utf8_lossy(&body).into_owned()
}

pub(crate) fn truncate_error(message: &str) -> String {
    let trimmed = message.trim();
    let (short, _) = truncate_chars(trimmed, MAX_ERROR_BODY_CHARS);
    short
}
