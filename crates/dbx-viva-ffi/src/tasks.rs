//! Long operations of dbx-core that the application follows and can cancel.
//!
//! dbx-core reports progress through callbacks, and the C ABI has one blocking call. A
//! method that starts an operation returns the ID of its task at once. `task.follow` then
//! waits for news of it, and `task.cancel` asks it to stop.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use dbx_core::connection::AppState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::session::Session;

#[derive(Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum TaskState {
    #[default]
    Running,
    Done,
    /// It stopped because the user asked it to. The last update tells how far it came.
    Cancelled,
    Failed,
}

/// What happened since the application last asked.
#[derive(Default, Serialize)]
pub(crate) struct News {
    updates: VecDeque<Value>,
    state: TaskState,
    error: Option<String>,
    /// The last update may give way to a newer one.
    #[serde(skip)]
    passing: bool,
}

#[derive(Default)]
pub(crate) struct Task {
    pub(crate) cancellation: CancellationToken,
    news: Mutex<News>,
    changed: Notify,
}

impl Task {
    /// Tell how far the operation is. The application reads only the newest of these, so
    /// that it cannot fall behind.
    pub(crate) fn report(&self, progress: &impl Serialize) {
        self.push(progress, true);
    }

    /// Tell something the application must not miss, such as a row that failed.
    pub(crate) fn tell(&self, update: &impl Serialize) {
        self.push(update, false);
    }

    /// Run an operation to its end. A cancelled one is told to stop and still has to clean
    /// up.
    pub(crate) async fn until_cancelled<T>(&self, operation: impl Future<Output = T>, stop: impl AsyncFnOnce()) -> T {
        tokio::pin!(operation);
        tokio::select! {
            biased;
            _ = self.cancellation.cancelled() => {
                stop().await;
                operation.await
            }
            result = &mut operation => result,
        }
    }

    fn push(&self, update: &impl Serialize, passing: bool) {
        let Ok(update) = serde_json::to_value(update) else { return };
        let mut news = self.news();
        if news.passing {
            news.updates.pop_back();
        }
        news.updates.push_back(update);
        news.passing = passing;
        drop(news);
        self.changed.notify_one();
    }

    fn finish(&self, result: Result<(), String>) {
        let mut news = self.news();
        news.state = match &result {
            Ok(()) => TaskState::Done,
            Err(_) if self.cancellation.is_cancelled() => TaskState::Cancelled,
            Err(_) => TaskState::Failed,
        };
        news.error = result.err();
        drop(news);
        self.changed.notify_one();
    }

    fn take(&self) -> Option<News> {
        let mut news = self.news();
        if news.updates.is_empty() && news.state == TaskState::Running {
            return None;
        }
        let state = news.state;
        Some(News { state, ..std::mem::take(&mut *news) })
    }

    fn news(&self) -> MutexGuard<'_, News> {
        self.news.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The tasks whose end the application has not heard yet.
#[derive(Default)]
pub(crate) struct Tasks(Mutex<HashMap<String, Arc<Task>>>);

impl Tasks {
    fn all(&self) -> MutexGuard<'_, HashMap<String, Arc<Task>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn get(&self, id: &str) -> Result<Arc<Task>, String> {
        self.all().get(id).cloned().ok_or_else(|| format!("Unknown task: {id}"))
    }

    /// End what still runs: a program that stops because of an error has not done it, and
    /// the end of the runtime waits for all of them.
    pub(crate) fn cancel(&self) {
        self.all().values().for_each(|task| task.cancellation.cancel());
    }
}

#[derive(Deserialize)]
pub(crate) struct TaskRequest {
    id: String,
}

impl Session {
    /// Start an operation and return the ID of its task. It runs on a thread of its own,
    /// as `dbx_core::export_runtime` has it, because these operations read and write files
    /// between their queries. An operation that stops early returns an error.
    pub(crate) fn start<F, Fut>(&self, operation: F) -> Result<String, String>
    where
        F: FnOnce(Arc<AppState>, Arc<Task>) -> Fut + Send + 'static,
        Fut: Future<Output = Result<(), String>>,
    {
        let id = uuid::Uuid::new_v4().to_string();
        let task = Arc::new(Task::default());
        self.tasks.all().insert(id.clone(), Arc::clone(&task));
        let (state, handle, followed) = (Arc::clone(&self.state), self.runtime.handle().clone(), Arc::clone(&task));
        let run = self.runtime.spawn_blocking(move || handle.block_on(operation(state, followed)));
        self.runtime.spawn(async move {
            // The application waits for the end, also of an operation that panicked.
            task.finish(run.await.unwrap_or_else(|error| Err(error.to_string())));
        });
        Ok(id)
    }

    /// Wait until there are news of a task. The one that tells its end is the last.
    pub(crate) fn follow_task(&self, request: TaskRequest) -> Result<News, String> {
        let task = self.tasks.get(&request.id)?;
        let news = self.runtime.block_on(async {
            loop {
                if let Some(news) = task.take() {
                    return news;
                }
                task.changed.notified().await;
            }
        });
        if news.state != TaskState::Running {
            self.tasks.all().remove(&request.id);
        }
        Ok(news)
    }

    /// Ask a task to stop. One that has just ended needs no answer.
    pub(crate) fn cancel_task(&self, request: TaskRequest) -> Result<(), String> {
        if let Ok(task) = self.tasks.get(&request.id) {
            task.cancellation.cancel();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{Task, TaskState};

    fn updates(task: &Task) -> Vec<i64> {
        task.take().map(|news| news.updates.iter().filter_map(|update| update.as_i64()).collect()).unwrap_or_default()
    }

    #[test]
    fn a_newer_report_replaces_an_unread_one_but_nothing_else() {
        let task = Task::default();
        task.report(&1);
        task.report(&2);
        assert_eq!(updates(&task), [2]);
        assert!(task.take().is_none());

        task.report(&3);
        task.tell(&4);
        task.report(&5);
        task.report(&6);
        assert_eq!(updates(&task), [4, 6]);

        task.tell(&7);
        task.report(&8);
        assert_eq!(updates(&task), [7, 8]);
    }

    #[test]
    fn the_end_tells_a_cancelled_task_from_a_failed_one() {
        let task = Task::default();
        task.report(&1);
        task.finish(Err("the disk is full".into()));
        let news = task.take().unwrap();
        assert!(news.state == TaskState::Failed && news.updates.len() == 1);
        assert_eq!(news.error.as_deref(), Some("the disk is full"));

        let task = Task::default();
        task.cancellation.cancel();
        task.finish(Err("Export cancelled".into()));
        assert!(task.take().unwrap().state == TaskState::Cancelled);

        let task = Task::default();
        task.cancellation.cancel();
        task.finish(Ok(()));
        assert!(task.take().unwrap().state == TaskState::Done, "it was over before it could stop");
    }
}
