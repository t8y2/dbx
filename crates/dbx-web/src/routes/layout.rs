use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use serde::Deserialize;

use crate::error::AppError;
use crate::state::WebState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveLayoutRequest {
    pub layout: serde_json::Value,
}

pub async fn save_sidebar_layout(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveLayoutRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.save_sidebar_layout(&body.layout).await.map_err(AppError::from)?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionalSaveLayoutRequest {
    pub layout: serde_json::Value,
    /// The layout the caller read. `null` means "the row must still be absent".
    #[serde(default)]
    pub expected: Option<serde_json::Value>,
    /// MCP group creation must re-check read-only and tool allowlist in the same transaction.
    #[serde(default)]
    pub require_group_create_allowed: bool,
    /// MCP connection moves must re-check the policy in the same transaction.
    #[serde(default)]
    pub require_group_mutation_allowed: bool,
}

#[derive(serde::Serialize)]
pub struct ConditionalSaveLayoutResponse {
    pub saved: bool,
}

/// Compare-and-swap save used by MCP group tools and desktop conflict-safe saves.
/// The plain `POST /layout/sidebar` keeps its last-writer-wins behavior.
pub async fn replace_sidebar_layout_if_unchanged(
    State(state): State<Arc<WebState>>,
    Json(body): Json<ConditionalSaveLayoutRequest>,
) -> Result<Json<ConditionalSaveLayoutResponse>, AppError> {
    let saved = if body.require_group_mutation_allowed {
        state.app.storage.replace_sidebar_layout_if_unchanged_for_group_move(body.expected.as_ref(), &body.layout).await
    } else if body.require_group_create_allowed {
        state
            .app
            .storage
            .replace_sidebar_layout_if_unchanged_for_group_create(body.expected.as_ref(), &body.layout)
            .await
    } else {
        state.app.storage.replace_sidebar_layout_if_unchanged(body.expected.as_ref(), &body.layout).await
    }
    .map_err(AppError::from)?;
    Ok(Json(ConditionalSaveLayoutResponse { saved }))
}

pub async fn load_sidebar_layout(State(state): State<Arc<WebState>>) -> Result<Json<serde_json::Value>, AppError> {
    let layout = state.app.storage.load_sidebar_layout().await.map_err(AppError::from)?;
    Ok(Json(layout.unwrap_or(serde_json::json!(null))))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTableVGroupsRequest {
    pub scope_key: String,
    pub layout: serde_json::Value,
}

pub async fn save_table_vgroups(
    State(state): State<Arc<WebState>>,
    Json(body): Json<SaveTableVGroupsRequest>,
) -> Result<Json<()>, AppError> {
    state.app.storage.save_table_vgroups(&body.scope_key, &body.layout).await.map_err(AppError::from)?;
    Ok(Json(()))
}

pub async fn load_table_vgroups(State(state): State<Arc<WebState>>) -> Result<Json<serde_json::Value>, AppError> {
    let layouts = state.app.storage.load_table_vgroups().await.map_err(AppError::from)?;
    Ok(Json(layouts))
}

pub async fn delete_table_vgroups_for_connection(
    State(state): State<Arc<WebState>>,
    axum::extract::Path(connection_id): axum::extract::Path<String>,
) -> Result<Json<()>, AppError> {
    state.app.storage.delete_table_vgroups_for_connection(&connection_id).await.map_err(AppError::from)?;
    Ok(Json(()))
}

#[cfg(test)]
mod tests {
    use super::{replace_sidebar_layout_if_unchanged, ConditionalSaveLayoutRequest};
    use crate::state::WebState;
    use axum::extract::State;
    use axum::Json;
    use dbx_core::connection::AppState;
    use dbx_core::mcp_access::{McpAccessLevel, McpAccessPolicy, McpAccessRule, McpRuleTarget};
    use serde_json::json;
    use std::sync::Arc;

    async fn test_web_state() -> (Arc<WebState>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dbx-web-layout-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let storage = dbx_core::persistence::test_storage::open(&dir.join("storage.db")).await.unwrap();
        let app = Arc::new(AppState::new_with_plugin_dir(storage, dir.join("plugins")));
        let state = Arc::new(WebState::for_tests(app, dir.clone()));
        (state, dir)
    }

    #[tokio::test]
    async fn conditional_sidebar_layout_route_enforces_cas_and_mcp_policy_modes() {
        let (state, dir) = test_web_state().await;
        let first = json!({ "groups": [{ "id": "g", "name": "G" }], "order": [{ "type": "group", "id": "g", "children": [] }] });
        let second = json!({ "groups": [{ "id": "g", "name": "G" }, { "id": "g2", "name": "G2" }], "order": [{ "type": "group", "id": "g", "children": [] }, { "type": "group", "id": "g2", "children": [] }] });

        let initial = replace_sidebar_layout_if_unchanged(
            State(state.clone()),
            Json(ConditionalSaveLayoutRequest {
                layout: first.clone(),
                expected: None,
                require_group_create_allowed: false,
                require_group_mutation_allowed: false,
            }),
        )
        .await
        .expect("initial CAS save");
        assert!(initial.0.saved);

        let stale = replace_sidebar_layout_if_unchanged(
            State(state.clone()),
            Json(ConditionalSaveLayoutRequest {
                layout: second.clone(),
                expected: None,
                require_group_create_allowed: false,
                require_group_mutation_allowed: false,
            }),
        )
        .await
        .expect("stale CAS check");
        assert!(!stale.0.saved);

        // v2 read-only blocks MCP group creation at commit time.
        state
            .app
            .storage
            .save_mcp_access_policy(&McpAccessPolicy { default_access: McpAccessLevel::Read, ..Default::default() })
            .await
            .unwrap();
        let blocked_create = replace_sidebar_layout_if_unchanged(
            State(state.clone()),
            Json(ConditionalSaveLayoutRequest {
                layout: second.clone(),
                expected: Some(first.clone()),
                require_group_create_allowed: true,
                require_group_mutation_allowed: false,
            }),
        )
        .await
        .err()
        .expect("read-only must block group create");
        assert!(blocked_create.message.contains("MCP_READ_ONLY"), "{}", blocked_create.message);

        // v2 group-scoped access blocks MCP group moves at commit time while still allowing creation.
        let mut group_scoped = McpAccessPolicy { default_access: McpAccessLevel::Write, ..Default::default() };
        group_scoped.rules.insert(
            McpRuleTarget::Group { id: "g".to_string() },
            McpAccessRule { visible: Some(true), ..Default::default() },
        );
        state.app.storage.save_mcp_access_policy(&group_scoped).await.unwrap();
        let blocked_move = replace_sidebar_layout_if_unchanged(
            State(state.clone()),
            Json(ConditionalSaveLayoutRequest {
                layout: second.clone(),
                expected: Some(first.clone()),
                require_group_create_allowed: false,
                require_group_mutation_allowed: true,
            }),
        )
        .await
        .err()
        .expect("group-scoped access must block group move");
        assert!(blocked_move.message.contains("MCP_POLICY_MOVE_BLOCKED"), "{}", blocked_move.message);

        let allowed_create = replace_sidebar_layout_if_unchanged(
            State(state.clone()),
            Json(ConditionalSaveLayoutRequest {
                layout: second.clone(),
                expected: Some(first),
                require_group_create_allowed: true,
                require_group_mutation_allowed: false,
            }),
        )
        .await
        .expect("writable policy allows empty group creation");
        assert!(allowed_create.0.saved);

        let _ = std::fs::remove_dir_all(dir);
    }
}
