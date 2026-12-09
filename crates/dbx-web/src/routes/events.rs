use std::{convert::Infallible, sync::Arc};

use axum::extract::State;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::{Stream, StreamExt};

use super::connection::{connection_idle_closed_stream, connection_liveness_stream};
use super::ssh_prompt::ssh_prompt_stream;
use crate::state::WebState;

/// Multiplex the global Web notifications so each browser tab uses just one
/// HTTP/1.1 connection for them, leaving room for regular API requests.
pub async fn app_events(State(state): State<Arc<WebState>>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let liveness = connection_liveness_stream(Arc::clone(&state));
    let idle_closed = connection_idle_closed_stream(&state);
    let ssh = ssh_prompt_stream(&state);

    Sse::new(async_stream::stream! {
        futures::pin_mut!(liveness, idle_closed, ssh);
        loop {
            let (event, name) = tokio::select! {
                event = liveness.next() => (event, "connection-liveness"),
                event = idle_closed.next() => (event, "connection-idle-closed"),
                event = ssh.next() => (event, "ssh-prompt"),
            };
            // Reconnecting replays the pending SSH prompts if their receiver lagged.
            let Some(event) = event else { break };
            yield Ok(event.event(name));
        }
    })
    .keep_alive(KeepAlive::default())
}
