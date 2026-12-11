//! Microsoft Entra browser sign-in for `authentication=ActiveDirectoryInteractive`.
//!
//! Like DBeaver and other JDBC clients, DBX signs in as the public client app that the Microsoft JDBC
//! driver ships, so neither the Azure CLI nor an app registration is needed. It runs the OAuth
//! authorization code flow with PKCE in the system browser and catches the redirect on a loopback port.
//! The connection's user name only pre-fills the browser: the account that actually signed in, read
//! from the ID token, must match it. Sessions are kept in memory per signed-in account and renewed
//! with their refresh token until DBX exits. Without a user name nothing is reused: each connection
//! shows the account picker.
//!
//! shortcut: signs in through the `organizations` authority, so guest (B2B) users of another tenant
//! cannot connect yet. Add a tenant parameter when someone needs that.

use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::entra::{is_fresh, json_str, CachedToken};

/// The public client ID of the Microsoft JDBC driver (`JDBC_FEDAUTH_CLIENT_ID` in mssql-jdbc).
const CLIENT_ID: &str = "7f98cb04-cd1e-40df-9140-3bf7e2cea4db";
const AUTHORITY: &str = "https://login.microsoftonline.com/organizations/oauth2/v2.0";
/// Azure SQL's resource keeps its trailing slash, hence the double slash before `.default`.
const SCOPE: &str = "https://database.windows.net//.default offline_access openid profile";
/// How long to wait for the person to finish signing in to the browser.
const SIGN_IN_WAIT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, PartialEq, Eq)]
struct Session {
    access: CachedToken,
    refresh_token: Option<String>,
    /// The signed-in account (`preferred_username` of the ID token).
    account: Option<String>,
}

/// Sessions by the lowercased account that signed in. The lock is held across the whole sign-in so
/// concurrent connections wait for one browser prompt instead of opening several.
static SESSIONS: tokio::sync::Mutex<BTreeMap<String, Session>> = tokio::sync::Mutex::const_new(BTreeMap::new());

/// Returns an Entra access token for Azure SQL as `user`, opening the browser only when that account
/// has no session that can be renewed.
pub(crate) async fn entra_interactive_token(user: &str, timeout: Duration) -> Result<String, String> {
    let user = user.trim();
    let mut sessions = SESSIONS.lock().await;
    if user.is_empty() {
        // The account is whatever the person picks, so the token is not cached for anyone.
        return Ok(browser_sign_in("", timeout).await?.access.token);
    }
    let key = user.to_lowercase();
    if let Some(session) = sessions.get(&key).filter(|session| is_fresh(&session.access, SystemTime::now())) {
        return Ok(session.access.token.clone());
    }
    let refreshed = match sessions.remove(&key) {
        Some(Session { refresh_token: Some(refresh_token), account, .. }) => {
            match redeem(&[("grant_type", "refresh_token"), ("refresh_token", &refresh_token)], timeout).await {
                // A refresh stays with the same account; Entra may omit a new refresh token or ID token.
                Ok(session) => Some(Session {
                    refresh_token: session.refresh_token.or(Some(refresh_token)),
                    account: session.account.or(account),
                    ..session
                }),
                Err(error) => {
                    log::info!("Microsoft Entra token refresh failed, signing in again: {error}");
                    None
                }
            }
        }
        _ => None,
    };
    let session = match refreshed {
        Some(session) => session,
        None => browser_sign_in(user, timeout).await?,
    };
    check_account(&session, user)?;
    let token = session.access.token.clone();
    sessions.insert(key, session);
    Ok(token)
}

/// The login hint does not bind the browser to an account, so the signed-in account must be the connection's user.
fn check_account(session: &Session, user: &str) -> Result<(), String> {
    match session.account.as_deref() {
        Some(account) if account.eq_ignore_ascii_case(user) => Ok(()),
        Some(account) => Err(format!(
            "Signed in to Microsoft Entra as {account}, but this connection's user is {user}. Sign in as {user}, or change the connection's user name."
        )),
        None => Err("The Microsoft Entra token response did not say which account signed in.".to_owned()),
    }
}

async fn browser_sign_in(login_hint: &str, timeout: Duration) -> Result<Session, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|error| format!("could not listen for the Microsoft Entra sign-in redirect: {error}"))?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    // The client app is registered with `http://localhost`; Entra accepts any port on it.
    let redirect_uri = format!("http://localhost:{port}");
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let state = uuid::Uuid::new_v4().simple().to_string();
    let url = authorize_url(&redirect_uri, &pkce_challenge(&verifier), &state, login_hint)?;
    open::that_detached(url.as_str())
        .map_err(|error| format!("could not open the browser for Microsoft Entra sign-in: {error}"))?;
    let code = tokio::time::timeout(SIGN_IN_WAIT, receive_code(&listener, &state))
        .await
        .map_err(|_| format!("Microsoft Entra sign-in was not completed within {}s", SIGN_IN_WAIT.as_secs()))??;
    redeem(
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect_uri),
            ("code_verifier", &verifier),
        ],
        timeout,
    )
    .await
}

fn authorize_url(redirect_uri: &str, challenge: &str, state: &str, login_hint: &str) -> Result<reqwest::Url, String> {
    let mut params = vec![
        ("client_id", CLIENT_ID),
        ("response_type", "code"),
        ("redirect_uri", redirect_uri),
        ("scope", SCOPE),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("state", state),
    ];
    if login_hint.is_empty() {
        params.push(("prompt", "select_account"));
    } else {
        params.push(("login_hint", login_hint));
    }
    reqwest::Url::parse_with_params(&format!("{AUTHORITY}/authorize"), &params).map_err(|error| error.to_string())
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Serves the loopback redirect until a request carries our `state`, and returns its authorization code.
async fn receive_code(listener: &TcpListener, state: &str) -> Result<String, String> {
    loop {
        let (mut stream, _) =
            listener.accept().await.map_err(|error| format!("Microsoft Entra sign-in redirect failed: {error}"))?;
        let mut buffer = vec![0; 16 * 1024];
        let read = stream.read(&mut buffer).await.unwrap_or(0);
        let request = String::from_utf8_lossy(&buffer[..read]);
        let target =
            request.lines().next().and_then(|line| line.strip_prefix("GET ")).and_then(|rest| rest.split(' ').next());
        // Ignore anything else the browser asks this port for, such as a favicon.
        let Some(outcome) = target.and_then(|target| parse_redirect(target, state)) else {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            continue;
        };
        let body = match &outcome {
            Ok(_) => "Signed in to DBX. You can close this tab.".to_owned(),
            Err(error) => format!("DBX could not sign in: {error}"),
        };
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
        return outcome;
    }
}

/// `None` when the request is not our redirect; otherwise the code or Entra's error.
fn parse_redirect(target: &str, state: &str) -> Option<Result<String, String>> {
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).ok()?;
    let params: BTreeMap<_, _> = url.query_pairs().collect();
    if params.get("state").map(|value| value.as_ref()) != Some(state) {
        return None;
    }
    if let Some(code) = params.get("code").filter(|code| !code.is_empty()) {
        return Some(Ok(code.to_string()));
    }
    let error = params.get("error_description").or_else(|| params.get("error"));
    Some(Err(error.map_or_else(|| "the redirect carried no authorization code".to_owned(), |error| error.to_string())))
}

async fn redeem(grant: &[(&str, &str)], timeout: Duration) -> Result<Session, String> {
    let mut form = vec![("client_id", CLIENT_ID), ("scope", SCOPE)];
    form.extend_from_slice(grant);
    let body: serde_json::Value = reqwest::Client::new()
        .post(format!("{AUTHORITY}/token"))
        .form(&form)
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| format!("Microsoft Entra token request failed: {error}"))?
        .json()
        .await
        .map_err(|error| format!("unexpected Microsoft Entra token response: {error}"))?;
    parse_token_response(&body, SystemTime::now())
}

fn parse_token_response(body: &serde_json::Value, now: SystemTime) -> Result<Session, String> {
    if let Some(error) = body.get("error_description").or_else(|| body.get("error")).and_then(|value| value.as_str()) {
        // Entra appends trace and correlation IDs on later lines.
        return Err(format!("Microsoft Entra sign-in failed: {}", error.lines().next().unwrap_or(error)));
    }
    let token = json_str(body, "access_token")?;
    let expires_in = body
        .get("expires_in")
        .and_then(|value| value.as_u64().or_else(|| value.as_str()?.parse().ok()))
        .ok_or("`expires_in` missing from the Microsoft Entra token response")?;
    let refresh_token = body.get("refresh_token").and_then(|value| value.as_str()).map(str::to_owned);
    let account = body.get("id_token").and_then(|value| value.as_str()).and_then(account_from_id_token);
    Ok(Session {
        access: CachedToken { token, expires_at: now + Duration::from_secs(expires_in) },
        refresh_token,
        account,
    })
}

/// Reads the signed-in account from an ID token. Its signature is not checked: it came straight
/// from the Entra token endpoint over TLS, and it only names the account the token belongs to.
fn account_from_id_token(id_token: &str) -> Option<String> {
    let payload = URL_SAFE_NO_PAD.decode(id_token.split('.').nth(1)?.trim_end_matches('=')).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    // Not `email`: it is a mutable profile attribute, not proof of which account signed in.
    ["preferred_username", "upn"]
        .into_iter()
        .find_map(|claim| claims.get(claim)?.as_str().filter(|value| !value.is_empty()))
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc_7636_example() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn authorize_url_carries_the_jdbc_client_and_login_hint() {
        let url = authorize_url("http://localhost:5000", "challenge", "state1", "me@example.com").unwrap();
        let params: BTreeMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["client_id"], CLIENT_ID);
        assert_eq!(params["redirect_uri"], "http://localhost:5000");
        assert_eq!(params["scope"], SCOPE);
        assert_eq!(params["login_hint"], "me@example.com");
        assert!(!params.contains_key("prompt"));
        let without_user = authorize_url("http://localhost:5000", "c", "s", "").unwrap();
        let params: BTreeMap<_, _> = without_user.query_pairs().collect();
        assert!(!params.contains_key("login_hint"));
        assert_eq!(params["prompt"], "select_account");
    }

    #[test]
    fn redirect_returns_code_only_for_our_state() {
        assert_eq!(parse_redirect("/?code=abc&state=s1", "s1"), Some(Ok("abc".into())));
        assert_eq!(parse_redirect("/?code=abc&state=other", "s1"), None);
        assert_eq!(parse_redirect("/favicon.ico", "s1"), None);
        assert_eq!(
            parse_redirect("/?error=access_denied&error_description=User%20cancelled&state=s1", "s1"),
            Some(Err("User cancelled".into()))
        );
    }

    #[test]
    fn token_response_yields_session_or_error() {
        let now = SystemTime::UNIX_EPOCH;
        let id_token = id_token(r#"{"preferred_username":"Me@Example.com","upn":"other@example.com"}"#);
        let session = parse_token_response(
            &serde_json::json!({"access_token":"eyJ","expires_in":3599,"refresh_token":"r1","id_token":id_token}),
            now,
        )
        .unwrap();
        assert_eq!(session.access.token, "eyJ");
        assert_eq!(session.access.expires_at, now + Duration::from_secs(3599));
        assert_eq!(session.refresh_token.as_deref(), Some("r1"));
        assert_eq!(session.account.as_deref(), Some("Me@Example.com"));
        let without_id_token =
            parse_token_response(&serde_json::json!({"access_token":"eyJ","expires_in":"60"}), now).unwrap();
        assert_eq!((without_id_token.refresh_token, without_id_token.account), (None, None));
        let error = parse_token_response(
            &serde_json::json!({"error":"invalid_grant","error_description":"AADSTS70008: expired.\r\nTrace ID: x"}),
            now,
        )
        .unwrap_err();
        assert_eq!(error, "Microsoft Entra sign-in failed: AADSTS70008: expired.");
    }

    fn id_token(claims: &str) -> String {
        format!("e30.{}.sig", URL_SAFE_NO_PAD.encode(claims))
    }

    #[test]
    fn account_comes_from_the_id_token_claims() {
        assert_eq!(account_from_id_token(&id_token(r#"{"upn":"u@example.com"}"#)).as_deref(), Some("u@example.com"));
        assert_eq!(account_from_id_token(&id_token(r#"{"preferred_username":""}"#)), None);
        assert_eq!(account_from_id_token(&id_token(r#"{"email":"me@example.com"}"#)), None);
        assert_eq!(account_from_id_token("not-a-jwt"), None);
    }

    #[test]
    fn only_the_connections_own_account_is_accepted() {
        let session = |account: Option<&str>| Session {
            access: CachedToken { token: "t".into(), expires_at: SystemTime::UNIX_EPOCH },
            refresh_token: None,
            account: account.map(str::to_owned),
        };
        assert!(check_account(&session(Some("Me@Example.com")), "me@example.com").is_ok());
        let error = check_account(&session(Some("other@example.com")), "me@example.com").unwrap_err();
        assert!(error.contains("as other@example.com") && error.contains("user is me@example.com"), "{error}");
        assert!(check_account(&session(None), "me@example.com").is_err());
    }
}
