//! Regression tests that build `AiConfig` directly from the TypeScript built-in
//! presets and send real HTTP requests (via DBX's reqwest client) to a local mock
//! server. No real provider credentials are used; loopback clients bypass proxies.
use dbx_ai_provider::agent_events::ToolDefinition;
use dbx_ai_provider::ai::{
    complete, resolve_endpoint, stream, stream_with_tools, test_connection_core, AiApiStyle, AiCompletionRequest,
    AiConfig, AiEffortCapability, AiEffortSelection, AiMessage, ToolCallRef,
};
use dbx_ai_provider::ai_effort::{static_effort_capability, validate_runtime_effort};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

const SETTINGS_STORE_TS: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../apps/desktop/src/stores/settingsStore.ts"));
const FAKE_API_KEY: &str = "dbx-preset-mock-key-not-a-real-credential";

#[derive(Debug, Clone)]
struct CapturedRequest {
    request_line: String,
    headers_lower: String,
    body: Value,
}

impl CapturedRequest {
    fn path_and_query(&self) -> &str {
        self.request_line.split_whitespace().nth(1).unwrap_or_default()
    }
}

struct MockResponse {
    status: u16,
    content_type: &'static str,
    body: String,
}

impl MockResponse {
    fn json(value: Value) -> Self {
        Self { status: 200, content_type: "application/json", body: value.to_string() }
    }

    fn sse(body: &str) -> Self {
        Self { status: 200, content_type: "text/event-stream", body: body.to_string() }
    }
}

struct MockServer {
    origin: String,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    task: JoinHandle<()>,
}

impl MockServer {
    async fn start(responses: Vec<MockResponse>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind loopback mock server");
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let responses = Arc::new(Mutex::new(VecDeque::from(responses)));
        let requests: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));

        let accept_responses = responses.clone();
        let accept_requests = requests.clone();
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let responses = accept_responses.clone();
                let requests = accept_requests.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0_u8; 4096];
                    let header_end = loop {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                        match socket.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let headers = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            if !name.eq_ignore_ascii_case("content-length") {
                                return None;
                            }
                            value.trim().parse::<usize>().ok()
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_length {
                        match socket.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let body = if content_length == 0 {
                        Value::Null
                    } else {
                        serde_json::from_slice(&buf[header_end..header_end + content_length])
                            .expect("JSON request body")
                    };
                    let request_line = headers.lines().next().unwrap_or_default().to_string();
                    // Record before responding so assertions right after client completion are race-free.
                    requests.lock().unwrap().push(CapturedRequest {
                        request_line,
                        headers_lower: headers.to_ascii_lowercase(),
                        body,
                    });

                    let response = responses.lock().unwrap().pop_front().expect("queued mock response");
                    let reason = if response.status == 200 { "OK" } else { "Mock Error" };
                    let head = format!(
                        "HTTP/1.1 {} {reason}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        response.status,
                        response.content_type,
                        response.body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(response.body.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });

        Self { origin, requests, task }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn preset_block<'a>(source: &'a str, key: &str) -> &'a str {
    let presets = source
        .split_once("export const AI_PROVIDER_PRESETS: Record<AiProvider, AiProviderPreset> = {")
        .expect("AI_PROVIDER_PRESETS declaration")
        .1;
    let presets = presets.split_once("\n};").expect("end of AI_PROVIDER_PRESETS").0;
    let marker = format!("\n  {key}: {{");
    let block = presets.split_once(&marker).unwrap_or_else(|| panic!("preset block for {key}")).1;
    block.split_once("\n  },").expect("end of preset entry").0
}

fn preset_string_field(block: &str, key: &str) -> String {
    let prefix = format!("{key}:");
    let raw = block
        .lines()
        .map(str::trim)
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("preset field {key}"));
    let literal = raw.trim().trim_end_matches(',').trim();
    literal
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or_else(|| panic!("expected string literal for {key}, got {raw}"))
        .to_string()
}

/// Builds `AiConfig` from the exact preset entry in `settingsStore.ts`, mirroring
/// frontend serde field names (`apiStyle`, `authMethod`, `maxRetries`).
fn preset_config(key: &str) -> AiConfig {
    let source = SETTINGS_STORE_TS.replace("\r\n", "\n");
    let block = preset_block(&source, key);
    serde_json::from_value(json!({
        "provider": preset_string_field(block, "provider"),
        "apiKey": FAKE_API_KEY,
        "authMethod": preset_string_field(block, "authMethod"),
        "endpoint": preset_string_field(block, "endpoint"),
        "model": preset_string_field(block, "model"),
        "apiStyle": preset_string_field(block, "apiStyle"),
        "enableThinking": true,
        "reasoningLevel": "default",
        "maxRetries": 0,
    }))
    .expect("deserialize AiConfig from preset fields")
}

/// Redirects a preset endpoint to the mock server while keeping its URL path.
fn point_at_mock(config: &mut AiConfig, origin: &str) {
    let url = reqwest::Url::parse(&config.endpoint).expect("valid preset endpoint URL");
    let path = url.path().trim_end_matches('/');
    if path.is_empty() {
        config.endpoint = origin.to_string();
    } else {
        config.endpoint = format!("{origin}{path}");
    }
}

fn user_request(config: &AiConfig, max_tokens: Option<u32>) -> AiCompletionRequest {
    AiCompletionRequest {
        config: config.clone(),
        system_prompt: "You are a SQL assistant. Reply concisely.".to_string(),
        messages: vec![AiMessage {
            role: "user".to_string(),
            content: "Reply with SELECT 1".to_string(),
            images: Vec::new(),
            tool_call_id: None,
            tool_calls: Vec::new(),
        }],
        task_contract: None,
        max_tokens,
        prompt_cache_key: None,
    }
}

fn list_tables_tool() -> ToolDefinition {
    ToolDefinition {
        name: Cow::Borrowed("list_tables"),
        description: Cow::Borrowed("List tables in a schema"),
        parameters: json!({
            "type": "object",
            "properties": { "schema": { "type": "string" } },
            "required": ["schema"],
        }),
        read_only: true,
        parallel_ok: true,
    }
}

fn enum_level(level: &str) -> AiEffortSelection {
    AiEffortSelection::Enum(level.to_string())
}

fn assert_enum_levels(config: &AiConfig, expected: &[&str]) {
    let AiEffortCapability::Enum { options, .. } =
        static_effort_capability(config, &config.model).expect("preset model effort capability")
    else {
        panic!("expected enum effort capability for {}", config.model);
    };
    assert_eq!(
        options.iter().map(|option| option.id.as_str()).collect::<Vec<_>>(),
        expected,
        "effort levels for {}",
        config.model
    );
}

#[tokio::test]
async fn openai_preset_chat_and_connection_probe_send_valid_requests() {
    let mut config = preset_config("openai");
    assert_eq!(config.model, "gpt-6-luna");
    assert_eq!(config.api_style, AiApiStyle::Completions);
    assert_eq!(resolve_endpoint(&config), "https://api.openai.com/v1/chat/completions");
    assert_enum_levels(&config, &["none", "low", "medium", "high", "xhigh", "max"]);
    config.runtime_effort = Some(enum_level("low"));
    assert!(validate_runtime_effort(&config).is_ok());
    config.runtime_effort = None;

    let server = MockServer::start(vec![
        MockResponse::json(json!({
            "choices": [{ "index": 0, "message": { "role": "assistant", "content": "SELECT 1" }, "finish_reason": "stop" }]
        })),
        MockResponse::sse(concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"SELECT\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\" 1\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        )),
        MockResponse::sse("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"OK\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n"),
    ])
    .await;
    point_at_mock(&mut config, &server.origin);

    // 1. Non-streaming complete() round trip (SQL explain/optimize path).
    let text = complete(&user_request(&config, Some(512))).await.expect("OpenAI preset complete");
    assert_eq!(text, "SELECT 1");

    // 2. Streaming chat round trip.
    let streamed = Arc::new(Mutex::new(String::new()));
    let streamed_out = streamed.clone();
    stream("openai-preset-stream", &user_request(&config, Some(512)), &Notify::new(), |chunk| {
        streamed_out.lock().unwrap().push_str(&chunk.delta);
    })
    .await
    .expect("OpenAI preset stream");
    assert_eq!(streamed.lock().unwrap().as_str(), "SELECT 1");

    // 3. Settings-page connection test probe with default (unset) runtime_effort.
    let probe = test_connection_core(&config).await.expect("OpenAI preset connection test");
    assert!(probe.success, "{probe:?}");
    assert_eq!(probe.model_used, config.model);

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    for captured in &requests[..2] {
        assert!(captured.request_line.starts_with("POST /v1/chat/completions "), "{}", captured.request_line);
        assert!(captured.headers_lower.contains(&format!("authorization: bearer {FAKE_API_KEY}")));
        assert_eq!(captured.body["model"], config.model);
        assert_eq!(captured.body["max_completion_tokens"], 512);
        assert!(captured.body.get("max_tokens").is_none());
        for sampling in ["temperature", "top_p", "top_logprobs", "logprobs"] {
            assert!(captured.body.get(sampling).is_none(), "{sampling} must be omitted for reasoning models");
        }
        assert_eq!(captured.body["messages"][0]["role"], "system");
        assert_eq!(captured.body["messages"][1]["role"], "user");
    }
    assert_eq!(requests[0].body["stream"], Value::Null);
    assert_eq!(requests[1].body["stream"], true);

    // Probe defaults to `medium` reasoning when effort is omitted, so budget must exceed 16 tokens.
    let probe_body = &requests[2].body;
    assert_eq!(probe_body["stream"], true);
    assert_eq!(probe_body["max_completion_tokens"], 256);
    assert!(probe_body.get("max_tokens").is_none());
    assert!(probe_body.get("temperature").is_none());
}

#[tokio::test]
async fn openai_preset_tool_requests_follow_chat_and_responses_contracts() {
    let mut config = preset_config("openai");
    let tool = list_tables_tool();

    // A. Default preset on Chat Completions: tools must pin reasoning_effort="none".
    let server = MockServer::start(vec![
        MockResponse::sse(concat!(
            "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"tool_calls\":[{\"index\":0,\"id\":\"call_oai_1\",\"type\":\"function\",\"function\":{\"name\":\"list_tables\",\"arguments\":\"{\\\"schema\\\":\\\"public\\\"}\"}}]},\"finish_reason\":null}]}\n\n",
            "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        )),
        MockResponse::sse(concat!(
            "data: {\"id\":\"chatcmpl-2\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_oai_2\",\"type\":\"function\",\"function\":{\"name\":\"list_tables\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        )),
    ])
    .await;
    point_at_mock(&mut config, &server.origin);

    let request = user_request(&config, Some(1024));
    let (calls, _) =
        stream_with_tools(&config, &request, "gpt6-tools-default", std::slice::from_ref(&tool), &Notify::new(), |_| {})
            .await
            .expect("default preset Chat Completions tool call");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "call_oai_1");
    assert_eq!(calls[0].name, "list_tables");
    assert_eq!(calls[0].arguments, json!({ "schema": "public" }));

    // Explicit `none` runtime effort is equally valid with Chat Completions tools.
    let mut none_config = config.clone();
    none_config.runtime_effort = Some(enum_level("none"));
    let none_request = user_request(&none_config, Some(1024));
    let (calls_none, _) = stream_with_tools(
        &none_config,
        &none_request,
        "gpt6-tools-none",
        std::slice::from_ref(&tool),
        &Notify::new(),
        |_| {},
    )
    .await
    .expect("explicit none effort tool call");
    assert_eq!(calls_none[0].id, "call_oai_2");

    // Explicit non-`none` reasoning on Chat Completions with tools fails fast and clearly (no HTTP request).
    let mut high_chat = config.clone();
    high_chat.runtime_effort = Some(enum_level("high"));
    let high_request = user_request(&high_chat, Some(1024));
    let error = stream_with_tools(
        &high_chat,
        &high_request,
        "gpt6-tools-rejected",
        std::slice::from_ref(&tool),
        &Notify::new(),
        |_| {},
    )
    .await
    .expect_err("high effort with Chat Completions tools must be rejected pre-flight");
    assert!(error.contains("reasoning_effort 'none'"), "{error}");
    assert!(error.contains("/responses"), "{error}");
    assert!(!error.contains(FAKE_API_KEY), "error must not leak key: {error}");
    assert_eq!(server.requests().len(), 2, "incompatible request must not hit the wire");

    let captured = &server.requests()[0];
    assert!(captured.request_line.starts_with("POST /v1/chat/completions "));
    assert_eq!(captured.body["model"], config.model);
    assert_eq!(captured.body["reasoning_effort"], "none");
    assert_eq!(captured.body["max_completion_tokens"], 1024);
    assert!(captured.body.get("max_tokens").is_none());
    assert!(captured.body.get("temperature").is_none());
    assert_eq!(captured.body["tool_choice"], "auto");
    assert_eq!(captured.body["tools"][0]["function"]["name"], "list_tables");
    assert_eq!(server.requests()[1].body["reasoning_effort"], "none");

    // B. Responses API path: reasoning with tools is fully supported (`reasoning.effort`, `max_output_tokens`).
    let responses_server = MockServer::start(vec![MockResponse::sse(concat!(
        "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"fc_item_1\",\"type\":\"function_call\",\"call_id\":\"call_resp_1\",\"name\":\"list_tables\",\"arguments\":\"\"}}\n\n",
        "data: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_item_1\",\"output_index\":0,\"delta\":\"{\\\"schema\\\":\\\"public\\\"}\"}\n\n",
        "data: {\"type\":\"response.function_call_arguments.done\",\"item_id\":\"fc_item_1\",\"output_index\":0,\"arguments\":\"{\\\"schema\\\":\\\"public\\\"}\"}\n\n",
        "data: [DONE]\n\n"
    ))])
    .await;
    let mut responses_config = config.clone();
    point_at_mock(&mut responses_config, &responses_server.origin);
    responses_config.api_style = AiApiStyle::Responses;
    assert_eq!(resolve_endpoint(&responses_config), format!("{}/v1/responses", responses_server.origin));
    responses_config.runtime_effort = Some(enum_level("high"));
    let responses_request = user_request(&responses_config, Some(1024));

    let (resp_calls, _) = stream_with_tools(
        &responses_config,
        &responses_request,
        "gpt6-responses-tools",
        std::slice::from_ref(&tool),
        &Notify::new(),
        |_| {},
    )
    .await
    .expect("Responses API tool call with high effort");
    assert_eq!(resp_calls.len(), 1);
    assert_eq!(resp_calls[0].id, "call_resp_1");
    assert_eq!(resp_calls[0].arguments, json!({ "schema": "public" }));

    let resp_requests = responses_server.requests();
    assert_eq!(resp_requests.len(), 1);
    assert!(resp_requests[0].request_line.starts_with("POST /v1/responses "));
    assert_eq!(resp_requests[0].body["model"], config.model);
    assert_eq!(resp_requests[0].body["reasoning"]["effort"], "high");
    assert_eq!(resp_requests[0].body["max_output_tokens"], 1024);
    assert!(resp_requests[0].body.get("max_tokens").is_none());
    assert!(resp_requests[0].body.get("max_completion_tokens").is_none());
    assert!(resp_requests[0].body.get("reasoning_effort").is_none());
    assert!(resp_requests[0].body.get("temperature").is_none());
    assert_eq!(resp_requests[0].body["tools"][0]["type"], "function");
}

#[tokio::test]
async fn claude_preset_sends_anthropic_messages_protocol() {
    let mut config = preset_config("claude");
    assert_ne!(config.model, "claude-sonnet-4-20250514");
    assert_eq!(config.api_style, AiApiStyle::Completions);
    assert_eq!(resolve_endpoint(&config), "https://api.anthropic.com/v1/messages");

    let server = MockServer::start(vec![
        MockResponse::json(json!({
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": config.model,
            "content": [{ "type": "text", "text": "SELECT 1" }],
            "stop_reason": "end_turn",
            "usage": { "input_tokens": 12, "output_tokens": 5 }
        })),
        MockResponse::sse(concat!(
            "event: content_block_delta\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"SELECT 1\"}}\n\n",
            "event: message_stop\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        )),
        MockResponse::sse(concat!(
            "event: content_block_delta\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
            "event: message_stop\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        )),
    ])
    .await;
    point_at_mock(&mut config, &server.origin);

    let text = complete(&user_request(&config, Some(256))).await.expect("Claude preset complete");
    assert_eq!(text, "SELECT 1");

    let streamed = Arc::new(Mutex::new(String::new()));
    let streamed_out = streamed.clone();
    stream("claude-preset-stream", &user_request(&config, Some(256)), &Notify::new(), |chunk| {
        streamed_out.lock().unwrap().push_str(&chunk.delta);
    })
    .await
    .expect("Claude preset stream");
    assert_eq!(streamed.lock().unwrap().as_str(), "SELECT 1");

    let probe = test_connection_core(&config).await.expect("Claude preset connection test");
    assert!(probe.success, "{probe:?}");
    assert_eq!(probe.model_used, config.model);

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    for captured in &requests {
        assert!(captured.request_line.starts_with("POST /v1/messages "), "{}", captured.request_line);
        assert!(captured.headers_lower.contains(&format!("x-api-key: {FAKE_API_KEY}")));
        assert!(captured.headers_lower.contains("anthropic-version: 2023-06-01"));
        assert_eq!(captured.body["model"], config.model);
        assert!(captured.body["max_tokens"].as_u64().is_some());
        assert!(captured.body.get("max_completion_tokens").is_none());
        assert!(captured.body["system"].as_str().is_some_and(|system| !system.is_empty()));
        assert_eq!(captured.body["messages"][0]["role"], "user");
        assert!(captured.body["messages"][0]["content"].as_str().is_some_and(|content| !content.is_empty()));
    }
    assert_eq!(requests[0].body["max_tokens"], 256);
    assert_eq!(requests[0].body["messages"][0]["content"], "Reply with SELECT 1");
    assert_eq!(requests[0].body["system"], "You are a SQL assistant. Reply concisely.");
    assert_eq!(requests[1].body["system"], "You are a SQL assistant. Reply concisely.");
    assert_eq!(requests[0].body.get("stream"), None);
    assert_eq!(requests[1].body["stream"], true);
}

#[tokio::test]
async fn gemini_preset_sends_generate_content_and_multiturn_tools() {
    let mut config = preset_config("gemini");
    assert_eq!(config.model, "gemini-3.8-flash");
    assert_eq!(
        resolve_endpoint(&config),
        format!("https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent", config.model)
    );
    assert_enum_levels(&config, &["low", "medium", "high"]);
    config.runtime_effort = Some(enum_level("medium"));
    assert!(validate_runtime_effort(&config).is_ok());
    config.runtime_effort = Some(enum_level("minimal"));
    assert!(validate_runtime_effort(&config).is_err());
    config.runtime_effort = Some(enum_level("low"));

    let tool_call_sse = MockResponse::sse(
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"thought\":true,\"thoughtSignature\":\"sig-gemini-1\"},{\"functionCall\":{\"id\":\"call_gemini_1\",\"name\":\"list_tables\",\"args\":{\"schema\":\"public\"}}}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":20,\"candidatesTokenCount\":8}}\n\n",
    );
    let final_text_sse =
        MockResponse::sse("data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"Found 1 table\"}]},\"finishReason\":\"STOP\"}]}\n\n");
    let server = MockServer::start(vec![
        MockResponse::json(json!({
            "candidates": [{ "content": { "role": "model", "parts": [{ "text": "SELECT 1" }] }, "finishReason": "STOP" }]
        })),
        MockResponse::sse("data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"OK\"}]},\"finishReason\":\"STOP\"}]}\n\n"),
        tool_call_sse,
        final_text_sse,
    ])
    .await;
    point_at_mock(&mut config, &server.origin);
    // Gemini test probe does not send runtime_effort body fields on its own, keep runtime_effort for tool requests only.
    let mut base_config = config.clone();
    base_config.runtime_effort = None;

    let text = complete(&user_request(&base_config, Some(512))).await.expect("Gemini preset complete");
    assert_eq!(text, "SELECT 1");

    let probe = test_connection_core(&base_config).await.expect("Gemini preset connection test");
    assert!(probe.success, "{probe:?}");
    assert_eq!(probe.model_used, config.model);

    // Two-turn tool conversation over HTTP with thoughtSignature and functionCall.id round-trip.
    let tools = [list_tables_tool()];
    let (first_calls, _) = stream_with_tools(
        &config,
        &user_request(&config, Some(2048)),
        "gemini-tools-turn-1",
        &tools,
        &Notify::new(),
        |_| {},
    )
    .await
    .expect("Gemini turn 1 tool stream");
    assert_eq!(first_calls.len(), 1);
    assert_eq!(first_calls[0].id, "call_gemini_1");
    assert_eq!(first_calls[0].name, "list_tables");

    let mut turn2 = user_request(&config, Some(2048));
    turn2.messages.push(AiMessage {
        role: "assistant".to_string(),
        content: String::new(),
        images: Vec::new(),
        tool_call_id: None,
        tool_calls: vec![ToolCallRef {
            id: first_calls[0].id.clone(),
            name: first_calls[0].name.clone(),
            arguments: first_calls[0].arguments.clone(),
            provider_payload: first_calls[0].provider_payload.clone(),
        }],
    });
    turn2.messages.push(AiMessage {
        role: "tool".to_string(),
        content: "[\"users\"]".to_string(),
        images: Vec::new(),
        tool_call_id: Some(first_calls[0].id.clone()),
        tool_calls: Vec::new(),
    });
    // Second turn streams text back through stream_with_tools' on_chunk callback.
    let final_text = Arc::new(Mutex::new(String::new()));
    let final_text_out = final_text.clone();
    let (second_calls, _) =
        stream_with_tools(&config, &turn2, "gemini-tools-turn-2", &tools, &Notify::new(), |chunk| {
            final_text_out.lock().unwrap().push_str(&chunk.delta);
        })
        .await
        .expect("Gemini turn 2 tool stream");
    assert!(second_calls.is_empty());
    assert_eq!(final_text.lock().unwrap().as_str(), "Found 1 table");

    let requests = server.requests();
    assert_eq!(requests.len(), 4);

    let base_path = format!("/v1beta/models/{}", config.model);
    let nonstream_path = format!("{base_path}:generateContent");
    let stream_path = format!("{base_path}:streamGenerateContent");
    assert!(requests[0].path_and_query().starts_with(&nonstream_path), "{}", requests[0].request_line);
    assert!(requests[0].path_and_query().contains(&format!("key={FAKE_API_KEY}")));
    assert_eq!(requests[0].body["generationConfig"]["maxOutputTokens"], 512);
    assert_eq!(requests[0].body["systemInstruction"]["parts"][0]["text"], "You are a SQL assistant. Reply concisely.");
    assert_eq!(requests[0].body["contents"][0]["role"], "user");

    assert!(requests[1].path_and_query().starts_with(&stream_path), "{}", requests[1].request_line);
    assert!(requests[1].path_and_query().contains("alt=sse"));
    assert_eq!(requests[1].body["generationConfig"]["maxOutputTokens"], 256);

    assert!(requests[2].path_and_query().starts_with(&stream_path), "{}", requests[2].request_line);
    assert_eq!(requests[2].body["tools"][0]["functionDeclarations"][0]["name"], "list_tables");
    assert_eq!(requests[2].body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "low");
    assert!(requests[2].body["generationConfig"]["thinkingConfig"].get("thinkingBudget").is_none());

    for captured in &requests {
        for sampling in ["temperature", "topP", "topK", "candidateCount"] {
            assert!(
                captured.body["generationConfig"].get(sampling).is_none(),
                "{sampling} must not be sent to Gemini 3.8 Flash"
            );
        }
    }

    // Turn 2 replays original model parts (incl. thoughtSignature and functionCall.id) and matched functionResponse.id.
    let turn2_contents = requests[3].body["contents"].as_array().expect("contents array");
    let model_turn = turn2_contents.iter().find(|turn| turn["role"] == "model").expect("model tool-call turn");
    assert!(model_turn["parts"].as_array().unwrap().iter().any(|part| part["thoughtSignature"] == "sig-gemini-1"));
    assert!(model_turn["parts"].as_array().unwrap().iter().any(|part| part["functionCall"]["id"] == "call_gemini_1"));
    let function_response = turn2_contents
        .iter()
        .flat_map(|turn| turn["parts"].as_array().into_iter().flatten())
        .find_map(|part| part.get("functionResponse"))
        .expect("functionResponse part in turn 2");
    assert_eq!(function_response["name"], "list_tables");
    assert_eq!(function_response["id"], "call_gemini_1");
    assert_eq!(function_response["response"]["content"], "[\"users\"]");
}
