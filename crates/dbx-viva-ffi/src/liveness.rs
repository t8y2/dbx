//! Connections that end without the user: those the keepalive of the core found dead, and
//! those that were idle for too long. The desktop client has the same in `connection.rs`.

use std::sync::Arc;
use std::time::Duration;

use dbx_core::connection::AppState;
use serde::Serialize;
use tokio::runtime::Runtime;
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;

use crate::prompts::Event;

/// How often connections are looked at that were idle. After the computer slept it is once.
const SWEEP: Duration = Duration::from_secs(30);

#[derive(Serialize)]
pub(crate) struct Closed {
    /// Missing when it is not known which, so that all have to be asked about.
    id: Option<String>,
    /// For how many seconds it was idle, when that is why.
    idle: Option<u64>,
}

pub(crate) fn watch(runtime: &Runtime, state: &Arc<AppState>, events: mpsc::Sender<Event>) {
    let sweeping = Arc::clone(state);
    runtime.spawn(async move {
        let mut ticker = tokio::time::interval(SWEEP);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            sweeping.sweep_idle_connections().await;
        }
    });
    let (mut lost, mut idle, state) =
        (state.subscribe_connection_liveness(), state.subscribe_connection_idle_closed(), Arc::clone(state));
    runtime.spawn(async move {
        loop {
            let closed = tokio::select! {
                message = lost.recv() => match message {
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    Ok(dbx_core::models::connection::ConnectionLivenessMessage::Lost { connection_id, .. }) => {
                        Closed { id: Some(connection_id), idle: None }
                    }
                    _ => Closed { id: None, idle: None },
                },
                event = idle.recv() => match event {
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                    Ok(event) => {
                        let configs = state.configs.read().await;
                        let seconds = configs.get(&event.connection_id).map(|config| config.idle_disconnect_secs);
                        Closed { id: Some(event.connection_id), idle: Some(seconds.unwrap_or_default()) }
                    }
                    Err(_) => Closed { id: None, idle: None },
                },
            };
            if events.send(Event::Closed(closed)).await.is_err() {
                return;
            }
        }
    });
}
