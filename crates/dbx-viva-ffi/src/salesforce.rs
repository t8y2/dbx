//! Signing in to Salesforce for the form of a connection, as the web client does.

use std::sync::Arc;
use std::time::Duration;

use dbx_core::salesforce_oauth::{
    SfBrowserOpener, SfDeviceAuthorization, SfDevicePoll, SfOauthParams, SfTokenSet, authorize_with_browser,
    device_authorization_request, device_poll, password_grant_token,
};
use serde::{Deserialize, Serialize};

use crate::session::Session;
use crate::tasks::Task;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SignIn {
    #[serde(flatten)]
    params: SfOauthParams,
    #[serde(flatten)]
    way: Way,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
enum Way {
    Oauth,
    Device,
    Password { username: String, password: String },
}

/// What the form is told while somebody signs in. It has secrets: do not log it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Step<'a> {
    /// A page to open in the browser.
    Page(&'a str),
    Code(&'a SfDeviceAuthorization),
    Token(&'a SfTokenSet),
    Expired,
    Denied(String),
}

impl Session {
    /// Start to sign in and return the ID of the task, which tells its steps.
    pub(crate) fn sign_in_to_salesforce(&self, request: SignIn) -> Result<String, String> {
        self.start(move |_, task| async move {
            let stopped = task.cancellation.clone();
            tokio::select! {
                _ = stopped.cancelled() => Err("Cancelled".into()),
                result = sign_in(&task, request) => result,
            }
        })
    }
}

async fn sign_in(task: &Arc<Task>, SignIn { params, way }: SignIn) -> Result<(), String> {
    let token = match way {
        Way::Oauth => {
            let teller = Arc::clone(task);
            let opener: SfBrowserOpener = Arc::new(move |page| {
                teller.tell(&Step::Page(page));
                Ok(())
            });
            authorize_with_browser(&params, &opener).await?
        }
        Way::Password { username, password } => password_grant_token(&params, &username, &password).await?,
        Way::Device => match follow_code(task, &params).await? {
            Some(token) => token,
            None => return Ok(()),
        },
    };
    task.tell(&Step::Token(&token));
    Ok(())
}

/// Wait until the code is entered somewhere. `None` when it is not any more.
async fn follow_code(task: &Task, params: &SfOauthParams) -> Result<Option<SfTokenSet>, String> {
    let code = device_authorization_request(params).await?;
    task.tell(&Step::Code(&code));
    let end = tokio::time::Instant::now() + Duration::from_secs(code.expires_in_secs);
    let mut pause = code.interval_secs.max(1);
    loop {
        tokio::time::sleep(Duration::from_secs(pause)).await;
        if tokio::time::Instant::now() >= end {
            task.tell(&Step::Expired);
            return Ok(None);
        }
        // A request that fails does not end it: the network can be back before the code expires.
        match device_poll(params, &code.device_code, pause).await {
            Err(_) => {}
            Ok(SfDevicePoll::Pending { interval_secs }) => pause = interval_secs.max(1),
            Ok(SfDevicePoll::Success { token }) => return Ok(Some(token)),
            Ok(SfDevicePoll::Expired) => {
                task.tell(&Step::Expired);
                return Ok(None);
            }
            Ok(SfDevicePoll::Denied { reason }) => {
                task.tell(&Step::Denied(reason.unwrap_or_default()));
                return Ok(None);
            }
        }
    }
}
