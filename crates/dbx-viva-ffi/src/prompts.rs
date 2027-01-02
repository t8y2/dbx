//! What the core asks the user while it logs in to an SSH server: whether to trust the
//! key of a server, and codes. It waits for the answer.

use std::collections::HashMap;
use std::sync::Mutex;

use dbx_core::db::ssh_prompt::{
    SshHostKeyNotice, SshPromptAnswer, SshPromptEnvelope, SshPromptRequest, install_ssh_notice_gateway,
    install_ssh_prompt_gateway,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc, oneshot};

use crate::liveness::Closed;
use crate::passwords::PasswordQuestion;
use crate::session::Session;

/// How many questions can wait. More are refused, which fails their connection.
const WAITING: usize = 16;

pub(crate) struct Prompts {
    inbox: AsyncMutex<Inbox>,
    own: mpsc::Sender<Event>,
    unanswered: Mutex<HashMap<String, oneshot::Sender<SshPromptAnswer>>>,
    ended: Notify,
}

struct Inbox {
    questions: mpsc::Receiver<SshPromptEnvelope>,
    notices: mpsc::Receiver<SshHostKeyNotice>,
    /// What this library asks itself.
    own: mpsc::Receiver<Event>,
}

/// What happened next. The interface asks for the next one until the end.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Event {
    Question(Box<SshPromptRequest>),
    Notice(SshHostKeyNotice),
    Password(PasswordQuestion),
    /// This client began to back a database up, or is done with it.
    Backup(bool),
    /// A connection ended, which the user did not do.
    Closed(Closed),
    /// What the MCP bridge did or asks, as the web client's events of the same names.
    Mcp {
        event: &'static str,
        payload: serde_json::Value,
    },
    End,
}

#[derive(Deserialize)]
pub(crate) struct Answer {
    id: String,
    answer: SshPromptAnswer,
}

impl Prompts {
    pub(crate) fn install() -> Self {
        let (questions, question_inbox) = mpsc::channel(WAITING);
        let (notices, notice_inbox) = mpsc::channel(WAITING);
        let (own, own_inbox) = mpsc::channel(WAITING);
        install_ssh_prompt_gateway(questions);
        install_ssh_notice_gateway(notices);
        Self {
            inbox: AsyncMutex::new(Inbox { questions: question_inbox, notices: notice_inbox, own: own_inbox }),
            own,
            unanswered: Mutex::default(),
            ended: Notify::new(),
        }
    }

    /// Send an event of this library. It reports whether that could be done.
    pub(crate) fn tell(&self, event: Event) -> bool {
        self.own.try_send(event).is_ok()
    }

    pub(crate) fn events(&self) -> mpsc::Sender<Event> {
        self.own.clone()
    }

    pub(crate) async fn next(&self) -> Event {
        let mut inbox = self.inbox.lock().await;
        let Inbox { questions, notices, own } = &mut *inbox;
        tokio::select! {
            Some(question) = questions.recv() => {
                let mut unanswered = self.unanswered.lock().unwrap();
                // Those the core no longer waits for.
                unanswered.retain(|_, answer| !answer.is_closed());
                unanswered.insert(question.request.id.clone(), question.responder);
                Event::Question(Box::new(question.request))
            }
            Some(notice) = notices.recv() => Event::Notice(notice),
            Some(event) = own.recv() => event,
            _ = self.ended.notified() => Event::End,
        }
    }
}

impl Session {
    /// Leaves a question unanswered, for a process that has no user.
    pub(crate) fn decline(&self, event: Event) {
        match event {
            Event::Question(question) => drop(self.prompts.unanswered.lock().unwrap().remove(&question.id)),
            Event::Password(_) => self.dismiss_passwords(),
            _ => {}
        }
    }

    /// Wait for the next question. It returns `End` once `end_prompts` was called.
    pub(crate) fn next_prompt(&self) -> Result<Event, String> {
        Ok(self.wait(async {
            let mut event = self.prompts.next().await;
            if let Event::Mcp { event, payload } = &mut event {
                crate::mcp::prepare(&self.state, &self.mcp, event, payload).await;
            }
            event
        }))
    }

    /// Answer a question. One the core gave up on is gone, which is not an error.
    pub(crate) fn answer_prompt(&self, answer: Answer) -> Result<(), String> {
        if let Some(waiting) = self.prompts.unanswered.lock().unwrap().remove(&answer.id) {
            let _ = waiting.send(answer.answer);
        }
        Ok(())
    }

    pub(crate) fn end_prompts(&self) -> Result<(), String> {
        self.dismiss_passwords();
        self.prompts.ended.notify_one();
        Ok(())
    }
}
