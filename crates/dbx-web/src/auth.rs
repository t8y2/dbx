use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::SaltString;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::extract::{Query, State};
use axum::http::{Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};

use crate::captcha::CAPTCHA_TTL;
use crate::state::{AuthMethod, SessionInfo, WebState};

#[derive(Deserialize)]
pub struct LoginRequest {
    pub password: String,
    /// Challenge id returned by `GET /auth/captcha`. Optional at the type level
    /// so `auth::setup` can reuse this body; `auth::login` rejects a missing or
    /// stale pair with `captcha_invalid`.
    #[serde(default)]
    pub captcha_id: Option<String>,
    #[serde(default)]
    pub captcha_code: Option<String>,
}

#[derive(Serialize)]
pub struct CaptchaResponse {
    pub id: String,
    /// `data:image/png;base64,...` so the client needs no second request and
    /// the challenge cannot be cached by an intermediary.
    pub image: String,
    pub expires_in: u64,
}

#[derive(Deserialize)]
pub struct ChangePasswordRequest {
    pub old_password: String,
    pub new_password: String,
}

#[derive(Serialize)]
pub struct AuthCheckResponse {
    pub authenticated: bool,
    pub required: bool,
    pub setup_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    login_branding: Option<LoginBranding>,
    /// Present only when OIDC is configured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oidc: Option<OidcInfo>,
    /// Identity of the currently authenticated user (only when `authenticated: true`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<UserIdentity>,
}

#[derive(Serialize)]
struct LoginBranding {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    logo: Option<String>,
}

fn login_branding() -> Option<LoginBranding> {
    let name = std::env::var("DBX_WEB_LOGIN_NAME").ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    // Only expose a static asset filename. Never send a filesystem path or a remote URL to the login page.
    let logo = std::env::var("DBX_WEB_LOGIN_LOGO").ok().map(|s| s.trim().to_owned()).filter(|file| {
        let Some((stem, extension)) = file.rsplit_once('.') else { return false };
        !stem.is_empty()
            && stem.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && matches!(extension.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg" | "webp")
    });
    (name.is_some() || logo.is_some()).then_some(LoginBranding { name, logo })
}

/// OIDC provider information returned to the frontend.
#[derive(Serialize)]
pub struct OidcInfo {
    pub enabled: bool,
    /// Label shown on the SSO button (from `DBX_OIDC_BUTTON_LABEL`).
    pub button_label: String,
    /// If true, the password login form should be hidden.
    pub password_disabled: bool,
}

/// Identity of the authenticated user (from session).
#[derive(Serialize)]
pub struct UserIdentity {
    pub sub: String,
    pub email: String,
    pub name: String,
    pub role: String,
    /// How the session was established ("password" or "oidc").
    pub method: String,
}

const MAX_ATTEMPTS: u32 = 5;
const LOCKOUT_SECS: u64 = 60;

fn session_cookie_path(state: &WebState) -> &str {
    state.public_base_path.as_str()
}

/// `Secure` is opt-in: LAN/HTTP deployments would otherwise never receive the
/// session cookie back. Reverse-proxy TLS deployments set DBX_WEB_COOKIE_SECURE=1.
fn cookie_secure_enabled(state: &WebState) -> bool {
    state.oidc.as_ref().map(|o| o.config.cookie_secure).unwrap_or_else(|| {
        static SECURE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *SECURE
            .get_or_init(|| matches!(std::env::var("DBX_WEB_COOKIE_SECURE").ok().as_deref(), Some("1") | Some("true")))
    })
}

pub(crate) fn session_cookie(state: &WebState, token: &str) -> String {
    let secure = if cookie_secure_enabled(state) { "; Secure" } else { "" };
    format!("dbx_session={token}; Path={}; HttpOnly; SameSite=Lax{secure}", session_cookie_path(state))
}

fn create_session_info(token: String, method: AuthMethod) -> SessionInfo {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    SessionInfo {
        token,
        method,
        sub: String::new(),
        email: String::new(),
        name: String::new(),
        role: "Admin".to_string(),
        claims: serde_json::Value::Null,
        created_at: now,
    }
}

fn api_path_suffix<'a>(path: &'a str, public_base_path: &str) -> Option<&'a str> {
    if let Some(suffix) = path.strip_prefix("/api/") {
        return Some(suffix);
    }
    let base = public_base_path.trim_end_matches('/');
    if base.is_empty() || base == "/" {
        return None;
    }
    path.strip_prefix(base)?.strip_prefix("/api/")
}

pub(crate) fn middleware_api_path_suffix<'a>(path: &'a str, public_base_path: &str) -> Option<&'a str> {
    if let Some(suffix) = api_path_suffix(path, public_base_path) {
        return Some(suffix);
    }

    let base = public_base_path.trim_end_matches('/');
    if !base.is_empty() && base != "/" && path.strip_prefix(base).is_some() {
        return None;
    }

    path.strip_prefix('/').filter(|suffix| !suffix.is_empty())
}

pub fn session_token_from_headers(headers: &axum::http::HeaderMap) -> Option<String> {
    let cookie_header = headers.get("cookie")?.to_str().ok()?;
    for pair in cookie_header.split(';') {
        let pair = pair.trim();
        if let Some(value) = pair.strip_prefix("dbx_session=") {
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn extract_session_token<B>(req: &Request<B>) -> Option<String> {
    session_token_from_headers(req.headers())
}

fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// Issue a login challenge. Unauthenticated by design (it is the pre-login
/// handshake), but bounded: `CaptchaStore` caps pending entries and expires
/// them, so this endpoint cannot be turned into a memory sink.
pub async fn captcha(State(state): State<Arc<WebState>>) -> Response {
    // `auto` only asks for a challenge once an attempt has failed, and `off`
    // never does, so the form decides from this response whether to show the
    // field at all.
    let failed_attempts = state.login_rate_limit.lock().await.fail_count;
    let mode = *state.captcha_mode.read().await;
    if !mode.requires_challenge(failed_attempts) {
        return StatusCode::NO_CONTENT.into_response();
    }
    let (id, png) = state.captchas.issue();
    let image = format!("data:image/png;base64,{}", BASE64.encode(&png));
    (
        StatusCode::OK,
        [("cache-control", "no-store")],
        Json(CaptchaResponse { id, image, expires_in: CAPTCHA_TTL.as_secs() }),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Password auth handlers
// ---------------------------------------------------------------------------

pub async fn login(State(state): State<Arc<WebState>>, Json(body): Json<LoginRequest>) -> Result<Response, StatusCode> {
    // If OIDC is enabled and password login is disabled, reject plaintext login
    if state.oidc.as_ref().map(|o| o.config.disable_password).unwrap_or(false) {
        return Err(StatusCode::FORBIDDEN);
    }

    let hash_guard = state.password_hash.read().await;
    let hash_str = match hash_guard.as_deref() {
        // No password configured: nothing to authenticate against. Answer
        // explicitly instead of an ok:true that reads as "authenticated" —
        // the API remains locked by the middleware until setup completes.
        Some(h) => h.to_string(),
        None => {
            return Ok((StatusCode::FORBIDDEN, Json(serde_json::json!({"error": "setup_required"}))).into_response());
        }
    };
    drop(hash_guard);

    // Captcha gate, when the configured mode demands one. It runs before the
    // rate-limit bookkeeping and the argon2 verification on purpose: a wrong or
    // missing challenge must not consume the password lockout budget (otherwise
    // five bogus captchas would lock the administrator out), and a bot must not
    // be able to spend our hashing CPU without solving an image first. `verify`
    // consumes the challenge either way, so the same image can never be
    // replayed.
    let failed_attempts = state.login_rate_limit.lock().await.fail_count;
    if state.captcha_mode.read().await.requires_challenge(failed_attempts) {
        let captcha_ok = state
            .captchas
            .verify(body.captcha_id.as_deref().unwrap_or_default(), body.captcha_code.as_deref().unwrap_or_default());
        if !captcha_ok {
            return Ok((StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "captcha_invalid"}))).into_response());
        }
    }

    // Check rate limit
    {
        let rl = state.login_rate_limit.lock().await;
        if let Some(locked_until) = rl.locked_until {
            if locked_until > std::time::Instant::now() {
                let remaining = (locked_until - std::time::Instant::now()).as_secs();
                return Ok((
                    StatusCode::TOO_MANY_REQUESTS,
                    Json(serde_json::json!({"error": format!("Please try again in {remaining}s")})),
                )
                    .into_response());
            }
        }
    }

    let parsed_hash = PasswordHash::new(&hash_str).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    if Argon2::default().verify_password(body.password.as_bytes(), &parsed_hash).is_err() {
        let mut rl = state.login_rate_limit.lock().await;
        rl.fail_count += 1;
        if rl.fail_count >= MAX_ATTEMPTS {
            rl.locked_until = Some(std::time::Instant::now() + std::time::Duration::from_secs(LOCKOUT_SECS));
            rl.fail_count = 0;
        }
        return Err(StatusCode::UNAUTHORIZED);
    }

    // Success — reset rate limit
    {
        let mut rl = state.login_rate_limit.lock().await;
        rl.fail_count = 0;
        rl.locked_until = None;
    }

    let token = uuid::Uuid::new_v4().to_string();
    let info = create_session_info(token.clone(), AuthMethod::Password);
    state.sessions.write().await.insert(token.clone(), info);

    let cookie = session_cookie(&state, &token);
    Ok((StatusCode::OK, [("set-cookie", cookie.as_str())], Json(serde_json::json!({"ok": true}))).into_response())
}

pub async fn setup(State(state): State<Arc<WebState>>, Json(body): Json<LoginRequest>) -> Result<Response, StatusCode> {
    if state.password_disabled {
        return Err(StatusCode::FORBIDDEN);
    }

    // Only allow setup when no password is configured
    if state.password_hash.read().await.is_some() {
        return Err(StatusCode::FORBIDDEN);
    }

    if body.password.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(body.password.as_bytes(), &salt)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .to_string();

    // Save to database
    state.app.storage.save_password_hash(&hash).await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Update in-memory state
    *state.password_hash.write().await = Some(hash);
    if state.migration_ready.load(std::sync::atomic::Ordering::Acquire) {
        if let Err(error) = state.web_mcp.reload(&state.app.storage, true).await {
            log::error!("Web MCP remained disabled after password setup: {error}");
        }
    }

    // Auto-login: create session
    let token = uuid::Uuid::new_v4().to_string();
    let info = create_session_info(token.clone(), AuthMethod::Password);
    state.sessions.write().await.insert(token.clone(), info);

    let cookie = session_cookie(&state, &token);
    Ok((StatusCode::OK, [("set-cookie", cookie.as_str())], Json(serde_json::json!({"ok": true}))).into_response())
}

pub async fn check(State(state): State<Arc<WebState>>, req: Request<axum::body::Body>) -> Json<AuthCheckResponse> {
    let oidc_info = state.oidc.as_ref().map(|oidc_svc| OidcInfo {
        enabled: true,
        button_label: oidc_svc.config.button_label.clone(),
        password_disabled: oidc_svc.config.disable_password,
    });

    // If password auth is fully disabled (no OIDC configured either), allow everything
    if state.password_disabled && state.oidc.is_none() {
        return Json(AuthCheckResponse {
            authenticated: true,
            required: false,
            setup_required: false,
            login_branding: None,
            oidc: None,
            user: None,
        });
    }

    // If OIDC is configured and password is disabled, auth IS required (via OIDC)
    let has_password = state.password_hash.read().await.is_some();
    let oidc_enabled = state.oidc.is_some();

    // Auth is required when: password hash exists OR OIDC is configured
    let required = has_password || oidc_enabled;

    if !required {
        // No password configured, no OIDC — setup required
        if !state.password_disabled {
            return Json(AuthCheckResponse {
                authenticated: false,
                required: false,
                setup_required: true,
                login_branding: login_branding(),
                oidc: oidc_info,
                user: None,
            });
        }
        return Json(AuthCheckResponse {
            authenticated: true,
            required: false,
            setup_required: false,
            login_branding: None,
            oidc: oidc_info,
            user: None,
        });
    }

    let session_guard = state.sessions.read().await;
    let session_info = extract_session_token(&req).and_then(|token| session_guard.get(&token).cloned());
    drop(session_guard);

    let (authenticated, user) = match session_info {
        Some(info) => {
            let user = UserIdentity {
                sub: info.sub.clone(),
                email: info.email.clone(),
                name: info.name.clone(),
                role: info.role.clone(),
                method: match info.method {
                    AuthMethod::Password => "password".to_string(),
                    AuthMethod::Oidc => "oidc".to_string(),
                },
            };
            (true, Some(user))
        }
        None => (false, None),
    };

    Json(AuthCheckResponse {
        authenticated,
        required,
        setup_required: false,
        login_branding: login_branding(),
        oidc: oidc_info,
        user,
    })
}

pub async fn change_password(
    State(state): State<Arc<WebState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<ChangePasswordRequest>,
) -> Result<Response, StatusCode> {
    // Session-bound: this endpoint used to sit outside the auth middleware,
    // giving unauthenticated callers an unlimited online guess at the admin
    // password with none of login's lockout. It now requires a live session
    // (defense in depth — the middleware gates it too) and, after a successful
    // change, revokes every OTHER session so a stolen old cookie cannot survive
    // a credential rotation.
    let current_token = session_token_from_headers(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    if !state.sessions.read().await.contains_key(&current_token) {
        return Err(StatusCode::UNAUTHORIZED);
    }

    let hash_guard = state.password_hash.read().await;
    let hash_str = match hash_guard.as_deref() {
        Some(h) => h.to_string(),
        None => return Err(StatusCode::BAD_REQUEST),
    };
    drop(hash_guard);

    if body.new_password.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    let parsed_hash = PasswordHash::new(&hash_str).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if Argon2::default().verify_password(body.old_password.as_bytes(), &parsed_hash).is_err() {
        return Err(StatusCode::UNAUTHORIZED);
    }

    let salt = SaltString::generate(&mut OsRng);
    let new_hash = Argon2::default()
        .hash_password(body.new_password.as_bytes(), &salt)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .to_string();

    state.app.storage.save_password_hash(&new_hash).await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    *state.password_hash.write().await = Some(new_hash);

    // Rotation revokes sibling sessions; only the caller stays logged in.
    {
        let mut sessions = state.sessions.write().await;
        let revoked: Vec<String> = sessions.keys().filter(|token| *token != &current_token).cloned().collect();
        for token in &revoked {
            dbx_core::query::pl_debug::pl_debug_revoke_web_owner_core(&state.app, token);
        }
        sessions.retain(|token, _| token == &current_token);
    }
    crate::routes::desktop_transactions::revoke_logged_out(&state).await;

    Ok((StatusCode::OK, Json(serde_json::json!({"ok": true}))).into_response())
}

pub async fn logout(State(state): State<Arc<WebState>>, req: Request<axum::body::Body>) -> Response {
    if let Some(token) = extract_session_token(&req) {
        {
            let mut sessions = state.sessions.write().await;
            sessions.remove(&token);
            dbx_core::query::pl_debug::pl_debug_revoke_web_owner_core(&state.app, &token);
        }
        crate::routes::desktop_transactions::revoke_logged_out(&state).await;
        // 登出只清除当前登录会话的临时密码，不影响其他会话与桌面端凭据。
        state.app.session_credentials.clear_owner(&token);
    }
    let cookie = format!("dbx_session=; Path={}; HttpOnly; Max-Age=0", session_cookie_path(&state));
    (StatusCode::OK, [("set-cookie", cookie.as_str())], Json(serde_json::json!({"ok": true}))).into_response()
}

// ---------------------------------------------------------------------------
// OIDC handlers
// ---------------------------------------------------------------------------

/// GET /api/auth/oidc/start — begin PKCE auth flow; redirects to IdP.
pub async fn oidc_start(State(state): State<Arc<WebState>>) -> Response {
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "OIDC is not configured"}))).into_response();
    };

    match oidc.begin_auth().await {
        Ok((_state_param, auth_url)) => Redirect::temporary(&auth_url).into_response(),
        Err(e) => {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": e.to_string()}))).into_response()
        }
    }
}

#[derive(Deserialize)]
pub struct OidcCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

/// GET /api/auth/oidc/callback — IdP redirects here with auth code.
pub async fn oidc_callback(State(state): State<Arc<WebState>>, Query(params): Query<OidcCallbackQuery>) -> Response {
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "OIDC is not configured"}))).into_response();
    };

    // IdP returned an error
    if let Some(err) = &params.error {
        let desc = params.error_description.as_deref().unwrap_or("");
        tracing::warn!("OIDC callback error from IdP: {err}: {desc}");
        return redirect_to_login_with_error(&state, "oidc_error").into_response();
    }

    let (code, state_param) = match (&params.code, &params.state) {
        (Some(c), Some(s)) => (c.as_str(), s.as_str()),
        _ => {
            return redirect_to_login_with_error(&state, "missing_params").into_response();
        }
    };

    // Retrieve and consume the pending PKCE state
    let pending = match oidc.take_pending_state(state_param).await {
        Some(p) => p,
        None => {
            tracing::warn!("OIDC callback: state parameter not found or expired");
            return redirect_to_login_with_error(&state, "invalid_state").into_response();
        }
    };

    // Exchange code and verify the id_token
    match oidc.exchange_and_verify(code, &pending).await {
        Ok((role, claims)) => {
            let token = uuid::Uuid::new_v4().to_string();
            let sub = claims.get("sub").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let email = claims.get("email").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = claims
                .get("name")
                .and_then(|v| v.as_str())
                .or_else(|| claims.get("preferred_username").and_then(|v| v.as_str()))
                .unwrap_or(&email)
                .to_string();

            let info = SessionInfo {
                token: token.clone(),
                method: AuthMethod::Oidc,
                sub,
                email,
                name,
                role,
                claims,
                created_at: now_unix(),
            };
            state.sessions.write().await.insert(token.clone(), info);

            tracing::info!("OIDC login successful for sub '{}' email '{}'", &info_debug_sub(&state, &token).await, "?");

            let cookie = session_cookie(&state, &token);
            let base = state.public_base_path.trim_end_matches('/');
            let redirect_path = format!("{base}/");
            (StatusCode::FOUND, [("set-cookie", cookie), ("location", redirect_path)]).into_response()
        }
        Err(e) => {
            tracing::warn!("OIDC verification failed: {e}");
            let error_code = match &e {
                crate::oidc::OidcError::AccessDenied(_) => "access_denied",
                crate::oidc::OidcError::Internal(_) => "oidc_error",
                crate::oidc::OidcError::EvaluationFailed(_) => "oidc_error",
            };
            redirect_to_login_with_error(&state, error_code).into_response()
        }
    }
}

async fn info_debug_sub(state: &WebState, token: &str) -> String {
    state.sessions.read().await.get(token).map(|i| i.sub.clone()).unwrap_or_default()
}

fn redirect_to_login_with_error(state: &WebState, code: &str) -> Redirect {
    let base = state.public_base_path.trim_end_matches('/');
    Redirect::temporary(&format!("{base}/?oidc_error={code}"))
}

pub async fn auth_middleware(
    State(state): State<Arc<WebState>>,
    req: Request<axum::body::Body>,
    next: Next,
) -> Response {
    // Only the bootstrap auth and OIDC endpoints are reachable without a session —
    // login/setup/check and oidc start/callback. change-password and logout require a session.
    let api_suffix = middleware_api_path_suffix(req.uri().path(), &state.public_base_path);
    if api_suffix.is_some_and(|suffix| {
        matches!(
            suffix,
            "auth/login" | "auth/setup" | "auth/check" | "auth/captcha" | "auth/oidc/start" | "auth/oidc/callback"
        )
    }) {
        return next.run(req).await;
    }

    // Non-API requests (static files) are always accessible.
    if api_suffix.is_none() {
        return next.run(req).await;
    }

    // If both password and OIDC are disabled, allow all requests
    if state.password_disabled && state.oidc.is_none() {
        return next.run(req).await;
    }

    // If there's no password hash AND no OIDC configured (setup required), block everything except auth
    let has_password = state.password_hash.read().await.is_some();
    let has_oidc = state.oidc.is_some();

    if !has_password && !has_oidc && !state.password_disabled {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    // Check session token
    let token = extract_session_token(&req);
    if let Some(ref token) = token {
        if state.sessions.read().await.contains_key(token) {
            // Inject session owner for credential isolation (see SessionCredentialStore).
            let owner = token.clone();
            return dbx_core::session_credentials::with_credential_owner(
                Some(owner),
                async move { next.run(req).await },
            )
            .await;
        }
    }

    StatusCode::UNAUTHORIZED.into_response()
}

#[cfg(test)]
mod tests {
    use super::{api_path_suffix, middleware_api_path_suffix};

    #[test]
    fn api_path_suffix_handles_root_api_paths() {
        assert_eq!(api_path_suffix("/api/auth/check", "/"), Some("auth/check"));
        assert_eq!(api_path_suffix("/api/query/execute", "/"), Some("query/execute"));
        assert_eq!(api_path_suffix("/dbx/api/auth/check", "/"), None);
    }

    #[test]
    fn api_path_suffix_handles_mounted_api_paths() {
        assert_eq!(api_path_suffix("/dbx/api/auth/check", "/dbx"), Some("auth/check"));
        assert_eq!(api_path_suffix("/tools/dbx/api/query/execute", "/tools/dbx"), Some("query/execute"));
        assert_eq!(api_path_suffix("/dbx/login", "/dbx"), None);
    }

    #[test]
    pub(crate) fn middleware_api_path_suffix_handles_nested_router_paths() {
        assert_eq!(middleware_api_path_suffix("/auth/check", "/"), Some("auth/check"));
        assert_eq!(middleware_api_path_suffix("/connection/list", "/"), Some("connection/list"));
        assert_eq!(middleware_api_path_suffix("/api/connection/list", "/"), Some("connection/list"));
        assert_eq!(middleware_api_path_suffix("/dbx/api/connection/list", "/dbx"), Some("connection/list"));
        assert_eq!(middleware_api_path_suffix("/dbx/login", "/dbx"), None);
    }
}
