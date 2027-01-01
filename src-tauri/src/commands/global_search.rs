use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use dbx_core::file_search::{self, GlobalSearchRequest, GlobalSearchResponse};

static ACTIVE_SEARCHES: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn active_searches() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    ACTIVE_SEARCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

struct ActiveSearchGuard {
    search_id: Option<String>,
    cancellation: Arc<AtomicBool>,
}

impl ActiveSearchGuard {
    fn register(search_id: Option<String>, cancellation: Arc<AtomicBool>) -> Self {
        if let Some(search_id) = search_id.as_ref() {
            active_searches().lock().unwrap().insert(search_id.clone(), cancellation.clone());
        }
        Self { search_id, cancellation }
    }
}

impl Drop for ActiveSearchGuard {
    fn drop(&mut self) {
        self.cancellation.store(true, Ordering::Relaxed);
        let Some(search_id) = self.search_id.as_ref() else {
            return;
        };
        let mut searches = active_searches().lock().unwrap();
        if searches.get(search_id).is_some_and(|registered| Arc::ptr_eq(registered, &self.cancellation)) {
            searches.remove(search_id);
        }
    }
}

#[tauri::command]
pub async fn global_search(request: GlobalSearchRequest) -> Result<GlobalSearchResponse, String> {
    if request.roots.is_empty() {
        return Ok(GlobalSearchResponse { matches: Vec::new(), errors: Vec::new() });
    }
    let cancellation = Arc::new(AtomicBool::new(false));
    let _active_search_guard = ActiveSearchGuard::register(request.search_id.clone(), cancellation.clone());
    // Filesystem walking + regex searching is blocking work; run it on a thread
    // pool so the Tauri main thread (and thus the webview) does not freeze.
    tauri::async_runtime::spawn_blocking(move || file_search::search(&request, &cancellation))
        .await
        .map_err(|error| format!("Failed to run global search: {error}"))
}

#[tauri::command]
pub async fn cancel_global_search(search_id: String) -> Result<(), String> {
    if let Some(cancellation) = active_searches().lock().unwrap().get(&search_id) {
        cancellation.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_search_guard_cancels_and_preserves_newer_registration() {
        let search_id = format!("guard-{}", uuid::Uuid::new_v4());
        let first_cancellation = Arc::new(AtomicBool::new(false));
        let first_guard = ActiveSearchGuard::register(Some(search_id.clone()), first_cancellation.clone());
        let second_cancellation = Arc::new(AtomicBool::new(false));
        let second_guard = ActiveSearchGuard::register(Some(search_id.clone()), second_cancellation.clone());

        drop(first_guard);

        assert!(first_cancellation.load(Ordering::Relaxed));
        assert!(!second_cancellation.load(Ordering::Relaxed));
        assert!(active_searches()
            .lock()
            .unwrap()
            .get(&search_id)
            .is_some_and(|registered| Arc::ptr_eq(registered, &second_cancellation)));

        drop(second_guard);

        assert!(second_cancellation.load(Ordering::Relaxed));
        assert!(!active_searches().lock().unwrap().contains_key(&search_id));
    }
}
