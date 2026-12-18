//! Bounded HTTP transport for the Exa MCP client.
//!
//! rmcp 3.5.1 reads JSON success bodies and HTTP error bodies without a size
//! limit in its reqwest transport. This wrapper keeps rmcp's MCP session and
//! SSE handling but applies DBX's response caps before any body is buffered:
//! 2 MiB for success JSON, 16 KiB for error bodies, and a per-event SSE byte
//! cap. Oversized bodies are rejected instead of being read into memory.

use std::collections::HashMap;
use std::fmt;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use bytes::Bytes;
use futures::stream::BoxStream;
use futures::{Stream, StreamExt};
use reqwest::header::{HeaderName, HeaderValue, ACCEPT, WWW_AUTHENTICATE};
use rmcp::model::{ClientJsonRpcMessage, JsonRpcMessage, ServerJsonRpcMessage};
use rmcp::transport::common::http_header::{EVENT_STREAM_MIME_TYPE, HEADER_SESSION_ID, JSON_MIME_TYPE};
use rmcp::transport::streamable_http_client::{
    AuthRequiredError, InsufficientScopeError, StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
};
use sse_stream::{Error as SseError, Sse, SseStream};

use super::http::{MAX_ERROR_BODY_BYTES, MAX_SUCCESS_BODY_BYTES};

/// Maximum raw size of one SSE event accepted from Exa MCP.
pub(crate) const MAX_SSE_EVENT_SIZE: usize = MAX_SUCCESS_BODY_BYTES;
const DEFAULT_MAX_SSE_EVENT_SIZE: usize = MAX_SSE_EVENT_SIZE;

#[derive(Debug)]
pub(crate) enum ExaHttpError {
    Reqwest(reqwest::Error),
    BodyTooLarge { limit: usize },
}

impl fmt::Display for ExaHttpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Reqwest(error) => write!(f, "{error}"),
            Self::BodyTooLarge { limit } => {
                write!(f, "response body exceeded the maximum size of {limit} bytes")
            }
        }
    }
}

impl std::error::Error for ExaHttpError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Reqwest(error) => Some(error),
            Self::BodyTooLarge { .. } => None,
        }
    }
}

impl From<reqwest::Error> for ExaHttpError {
    fn from(error: reqwest::Error) -> Self {
        Self::Reqwest(error)
    }
}

#[derive(Clone)]
pub(crate) struct BoundedHttpClient {
    inner: reqwest::Client,
}

impl BoundedHttpClient {
    pub(crate) fn new() -> Result<Self, reqwest::Error> {
        let inner = reqwest::Client::builder()
            .pool_max_idle_per_host(0)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()?;
        Ok(Self { inner })
    }
}

fn client_error(error: reqwest::Error) -> StreamableHttpError<ExaHttpError> {
    StreamableHttpError::Client(ExaHttpError::Reqwest(error))
}

fn apply_custom_headers(
    mut builder: reqwest::RequestBuilder,
    custom_headers: HashMap<HeaderName, HeaderValue>,
) -> Result<reqwest::RequestBuilder, StreamableHttpError<ExaHttpError>> {
    for (name, value) in custom_headers {
        if name.as_str().eq_ignore_ascii_case("accept")
            || name.as_str().eq_ignore_ascii_case(HEADER_SESSION_ID)
            || name.as_str().eq_ignore_ascii_case("last-event-id")
        {
            return Err(StreamableHttpError::ReservedHeaderConflict(name.to_string()));
        }
        builder = builder.header(name, value);
    }
    Ok(builder)
}

fn extract_scope_from_header(header: &str) -> Option<String> {
    let lower = header.to_ascii_lowercase();
    let start = lower.find("scope=")? + "scope=".len();
    let rest = &header[start..];
    let value = if let Some(stripped) = rest.strip_prefix('"') {
        stripped.split('"').next().unwrap_or("")
    } else {
        rest.split(|c: char| c == ',' || c == ';' || c.is_whitespace()).next().unwrap_or("")
    };
    (!value.is_empty()).then(|| value.to_string())
}

fn parse_json_rpc_error(body: &str) -> Option<ServerJsonRpcMessage> {
    match serde_json::from_str::<ServerJsonRpcMessage>(body) {
        Ok(message @ JsonRpcMessage::Error(_)) => Some(message),
        _ => None,
    }
}

fn is_non_request_message(message: &ClientJsonRpcMessage) -> bool {
    matches!(
        message,
        ClientJsonRpcMessage::Notification(_) | ClientJsonRpcMessage::Response(_) | ClientJsonRpcMessage::Error(_)
    )
}

async fn read_body_bounded(mut response: reqwest::Response, cap: usize) -> Result<Vec<u8>, ExaHttpError> {
    if response.content_length().is_some_and(|length| length > cap as u64) {
        return Err(ExaHttpError::BodyTooLarge { limit: cap });
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(ExaHttpError::Reqwest)? {
        if body.len().saturating_add(chunk.len()) > cap {
            return Err(ExaHttpError::BodyTooLarge { limit: cap });
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn read_error_body_bounded(mut response: reqwest::Response, cap: usize) -> String {
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = cap.saturating_sub(body.len());
                if remaining == 0 {
                    break;
                }
                body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                if body.len() >= cap {
                    break;
                }
            }
            _ => break,
        }
    }
    String::from_utf8_lossy(&body).into_owned()
}

fn map_auth_headers<E: std::error::Error + Send + Sync + 'static>(
    response: &reqwest::Response,
) -> Result<(), StreamableHttpError<E>> {
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        if let Some(header) = response.headers().get(WWW_AUTHENTICATE) {
            let header = header
                .to_str()
                .map_err(|_| StreamableHttpError::UnexpectedServerResponse("invalid www-authenticate header".into()))?
                .to_string();
            return Err(StreamableHttpError::AuthRequired(AuthRequiredError::new(header)));
        }
    }
    if status == reqwest::StatusCode::FORBIDDEN {
        if let Some(header) = response.headers().get(WWW_AUTHENTICATE) {
            let header = header
                .to_str()
                .map_err(|_| StreamableHttpError::UnexpectedServerResponse("invalid www-authenticate header".into()))?
                .to_string();
            let scope = extract_scope_from_header(&header);
            return Err(StreamableHttpError::InsufficientScope(InsufficientScopeError::new(header, scope)));
        }
    }
    Ok(())
}

impl BoundedHttpClient {
    async fn post_bounded(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<ExaHttpError>> {
        let mut request = self
            .inner
            .post(uri.as_ref())
            .header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "))
            .json(&message);
        if let Some(auth_header) = auth_header {
            request = request.bearer_auth(auth_header);
        }
        let session_was_attached = session_id.is_some();
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        request = apply_custom_headers(request, custom_headers)?;
        let response = request.send().await.map_err(client_error)?;
        map_auth_headers::<ExaHttpError>(&response)?;
        let status = response.status();
        if matches!(status, reqwest::StatusCode::ACCEPTED | reqwest::StatusCode::NO_CONTENT) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        if status == reqwest::StatusCode::NOT_FOUND && session_was_attached {
            return Err(StreamableHttpError::SessionExpired);
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .map(|value| String::from_utf8_lossy(value.as_bytes()).to_string());
        let content_length = response.content_length();
        let session_id =
            response.headers().get(HEADER_SESSION_ID).and_then(|value| value.to_str().ok()).map(str::to_string);
        // Some servers answer a notification/response with an empty 200 instead of 202.
        if status.is_success() && content_length == Some(0) && is_non_request_message(&message) {
            return Ok(StreamableHttpPostResponse::Accepted);
        }
        if !status.is_success() {
            let body = read_error_body_bounded(response, MAX_ERROR_BODY_BYTES).await;
            if content_type.as_deref().is_some_and(|ct| ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes())) {
                if let Some(message) = parse_json_rpc_error(&body) {
                    return Ok(StreamableHttpPostResponse::Json(message, session_id));
                }
            }
            return Err(StreamableHttpError::UnexpectedServerResponse(std::borrow::Cow::Owned(format!(
                "HTTP {status}: {body}"
            ))));
        }
        match content_type.as_deref() {
            Some(ct) if ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes()) => {
                let stream = bounded_sse_stream(response.bytes_stream(), max_sse_event_size);
                Ok(StreamableHttpPostResponse::Sse(stream, session_id))
            }
            Some(ct) if ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes()) => {
                let body =
                    read_body_bounded(response, MAX_SUCCESS_BODY_BYTES).await.map_err(StreamableHttpError::Client)?;
                match serde_json::from_slice::<ServerJsonRpcMessage>(&body) {
                    Ok(parsed) => Ok(StreamableHttpPostResponse::Json(parsed, session_id)),
                    Err(error) if is_non_request_message(&message) => {
                        log::warn!("could not parse JSON response as ServerJsonRpcMessage: {error}");
                        Ok(StreamableHttpPostResponse::Accepted)
                    }
                    Err(error) => Err(StreamableHttpError::UnexpectedServerResponse(std::borrow::Cow::Owned(format!(
                        "could not parse JSON response as ServerJsonRpcMessage: {error}"
                    )))),
                }
            }
            _ => Err(StreamableHttpError::UnexpectedContentType(content_type)),
        }
    }

    async fn get_stream_bounded(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, StreamableHttpError<ExaHttpError>> {
        let mut request =
            self.inner.get(uri.as_ref()).header(ACCEPT, [EVENT_STREAM_MIME_TYPE, JSON_MIME_TYPE].join(", "));
        if let Some(session_id) = session_id {
            request = request.header(HEADER_SESSION_ID, session_id.as_ref());
        }
        if let Some(last_event_id) = last_event_id {
            request = request.header("Last-Event-Id", last_event_id);
        }
        if let Some(auth_header) = auth_header {
            request = request.bearer_auth(auth_header);
        }
        request = apply_custom_headers(request, custom_headers)?;
        let response = request.send().await.map_err(client_error)?;
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Err(StreamableHttpError::ServerDoesNotSupportSse);
        }
        map_auth_headers::<ExaHttpError>(&response)?;
        let response = response.error_for_status().map_err(client_error)?;
        match response.headers().get(reqwest::header::CONTENT_TYPE) {
            Some(ct)
                if !ct.as_bytes().starts_with(EVENT_STREAM_MIME_TYPE.as_bytes())
                    && !ct.as_bytes().starts_with(JSON_MIME_TYPE.as_bytes()) =>
            {
                return Err(StreamableHttpError::UnexpectedContentType(Some(
                    String::from_utf8_lossy(ct.as_bytes()).to_string(),
                )));
            }
            None => return Err(StreamableHttpError::UnexpectedContentType(None)),
            _ => {}
        }
        Ok(bounded_sse_stream(response.bytes_stream(), max_sse_event_size))
    }
}

impl StreamableHttpClient for BoundedHttpClient {
    type Error = ExaHttpError;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.post_bounded(uri, message, session_id, auth_header, custom_headers, DEFAULT_MAX_SSE_EVENT_SIZE).await
    }

    async fn post_message_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.post_bounded(uri, message, session_id, auth_header, custom_headers, max_sse_event_size).await
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        let mut request = self.inner.delete(uri.as_ref()).header(HEADER_SESSION_ID, session_id.as_ref());
        if let Some(auth_header) = auth_header {
            request = request.bearer_auth(auth_header);
        }
        request = apply_custom_headers(request, custom_headers)?;
        let response = request.send().await.map_err(client_error)?;
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            return Ok(());
        }
        response.error_for_status().map_err(client_error)?;
        Ok(())
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, StreamableHttpError<Self::Error>> {
        self.get_stream_bounded(uri, session_id, last_event_id, auth_header, custom_headers, DEFAULT_MAX_SSE_EVENT_SIZE)
            .await
    }

    async fn get_stream_with_max_sse_event_size(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        auth_header: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        max_sse_event_size: usize,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, StreamableHttpError<Self::Error>> {
        self.get_stream_bounded(uri, session_id, last_event_id, auth_header, custom_headers, max_sse_event_size).await
    }
}

#[derive(Debug)]
enum BoundedSseStreamError {
    Source(Box<dyn std::error::Error + Send + Sync>),
    EventTooLarge { max_size: usize },
}

impl fmt::Display for BoundedSseStreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Source(error) => write!(f, "{error}"),
            Self::EventTooLarge { max_size } => write!(f, "SSE event exceeded the maximum size of {max_size} bytes"),
        }
    }
}

impl std::error::Error for BoundedSseStreamError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Source(error) => Some(error.as_ref()),
            Self::EventTooLarge { .. } => None,
        }
    }
}

#[derive(Debug)]
struct SseEventSizeLimiter {
    max_size: usize,
    retained_size: usize,
    line_size: usize,
    line_is_comment: bool,
    previous_was_cr: bool,
}

impl SseEventSizeLimiter {
    fn new(max_size: usize) -> Self {
        Self { max_size, retained_size: 0, line_size: 0, line_is_comment: false, previous_was_cr: false }
    }

    fn observe(&mut self, chunk: &[u8]) -> Result<(), ()> {
        for &byte in chunk {
            if self.previous_was_cr {
                self.previous_was_cr = false;
                if byte == b'\n' {
                    continue;
                }
            }
            match byte {
                b'\r' => {
                    self.finish_line()?;
                    self.previous_was_cr = true;
                }
                b'\n' => self.finish_line()?,
                _ => {
                    if self.line_size == 0 {
                        self.line_is_comment = byte == b':';
                    }
                    self.line_size = self.line_size.saturating_add(1);
                    self.check_limit()?;
                }
            }
        }
        Ok(())
    }

    fn finish_line(&mut self) -> Result<(), ()> {
        if self.line_size == 0 {
            self.retained_size = 0;
        } else if !self.line_is_comment {
            self.retained_size = self.retained_size.saturating_add(self.line_size).saturating_add(1);
        }
        self.line_size = 0;
        self.line_is_comment = false;
        self.check_limit()
    }

    fn check_limit(&self) -> Result<(), ()> {
        if self.retained_size.saturating_add(self.line_size) > self.max_size {
            Err(())
        } else {
            Ok(())
        }
    }
}

struct BoundedSseByteStream<S> {
    inner: Pin<Box<S>>,
    limiter: SseEventSizeLimiter,
    failed: bool,
}

impl<S, E> Stream for BoundedSseByteStream<S>
where
    S: Stream<Item = Result<Bytes, E>>,
    E: std::error::Error + Send + Sync + 'static,
{
    type Item = Result<Bytes, BoundedSseStreamError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if this.failed {
            return Poll::Ready(None);
        }
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                if this.limiter.observe(&chunk).is_err() {
                    this.failed = true;
                    Poll::Ready(Some(Err(BoundedSseStreamError::EventTooLarge { max_size: this.limiter.max_size })))
                } else {
                    Poll::Ready(Some(Ok(chunk)))
                }
            }
            Poll::Ready(Some(Err(error))) => {
                this.failed = true;
                Poll::Ready(Some(Err(BoundedSseStreamError::Source(Box::new(error)))))
            }
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

fn bounded_sse_stream<S, E>(stream: S, max_event_size: usize) -> BoxStream<'static, Result<Sse, SseError>>
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: std::error::Error + Send + Sync + 'static,
{
    let bounded = BoundedSseByteStream {
        inner: Box::pin(stream),
        limiter: SseEventSizeLimiter::new(max_event_size),
        failed: false,
    };
    SseStream::from_bytes_stream(bounded).boxed()
}

#[cfg(test)]
mod tests {
    use futures::StreamExt;

    use super::super::test_http::spawn_once_server;
    use super::*;

    #[tokio::test]
    async fn success_and_error_body_reads_enforce_caps() {
        let client = BoundedHttpClient::new().unwrap();

        let body = "A".repeat(MAX_SUCCESS_BODY_BYTES + 16);
        let (endpoint, server) =
            spawn_once_server(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{body}")).await;
        let response = client.inner.get(format!("{endpoint}/large")).send().await.unwrap();
        let error = read_body_bounded(response, MAX_SUCCESS_BODY_BYTES).await.unwrap_err();
        assert!(matches!(error, ExaHttpError::BodyTooLarge { .. }));
        let _ = server.await.unwrap();

        let (endpoint, server) = spawn_once_server(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            MAX_SUCCESS_BODY_BYTES + 1
        ))
        .await;
        let response = client.inner.get(format!("{endpoint}/large-length")).send().await.unwrap();
        let error = read_body_bounded(response, MAX_SUCCESS_BODY_BYTES).await.unwrap_err();
        assert!(matches!(error, ExaHttpError::BodyTooLarge { .. }));
        let _ = server.await.unwrap();

        let body = "E".repeat(MAX_ERROR_BODY_BYTES + 1024);
        let (endpoint, server) =
            spawn_once_server(format!("HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\n\r\n{body}"))
                .await;
        let response = client.inner.get(format!("{endpoint}/error")).send().await.unwrap();
        let body = read_error_body_bounded(response, MAX_ERROR_BODY_BYTES).await;
        assert_eq!(body.len(), MAX_ERROR_BODY_BYTES);
        let _ = server.await.unwrap();
    }

    #[tokio::test]
    async fn sse_event_size_is_enforced() {
        let chunk = Bytes::from(format!("data: {}\n\n", "A".repeat(64)));
        let stream = futures::stream::iter(vec![Ok::<Bytes, std::io::Error>(chunk)]);
        let mut sse = bounded_sse_stream(stream, 32);
        let error = sse.next().await.unwrap().unwrap_err();
        assert!(error.to_string().contains("maximum size"), "{error}");
    }
}
