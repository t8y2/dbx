//! Nacos: what the console of a namespace, its dashboard and its access control ask of a
//! server. It calls what the web server's `/nacos` routes call, which also refuse to write
//! on a read-only connection.

use std::path::PathBuf;
use std::sync::LazyLock;
use std::sync::mpsc::Sender;

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseConnectionInfo, DatabaseType};
use dbx_core::nacos::config::{
    NACOS_CONSOLE_SESSION_PASSWORD, NACOS_PRIMARY_SESSION_PASSWORD, take_transient_passwords,
};
use dbx_core::nacos::{
    NacosAccessOperationRequest, NacosAccessOperationRetry, NacosConfigHistoryKey, NacosConfigHistoryQuery,
    NacosConfigKey, NacosConfigQuery, NacosConfigRollbackRequest, NacosConfigSelector, NacosConfigTransferRequest,
    NacosConfigUpsert, NacosConflictPolicy, NacosContentSearchRequest, NacosDashboardQuery, NacosInstanceQuery,
    NacosInstanceRef, NacosInstanceRegistration, NacosInstanceUpdateRequest, NacosNamespaceCreate, NacosNamespaceInfo,
    NacosNamespaceUpdate, NacosRoleBinding, NacosRoleQuery, NacosServiceQuery, NacosServiceUpsert, NacosUserCreate,
    NacosUserQuery, NacosUserUpdate, batch, service as nacos,
};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::connections::{ConnectionDraft, ConnectionSummary, OWNER, probe};
use crate::methods::with;
use crate::mongo_script::{Call, ask, start};
use crate::session::{Session, configured};

const SOURCE: &str = include_str!("../js/nacos.js");

/// The web client's rules for configurations, in an engine of their own.
static SCRIPT: LazyLock<Sender<Call>> = LazyLock::new(|| start("nacos script", SOURCE, "nacos"));

/// A request about a connection. The core has a type for the rest of it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct On<T> {
    pub(crate) connection_id: String,
    #[serde(default = "Option::default")]
    body: Option<T>,
}

impl<T> On<T> {
    pub(crate) fn body(self) -> Result<(String, T), String> {
        Ok((self.connection_id, self.body.ok_or("Invalid parameters: missing field `body`")?))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Export {
    selector: NacosConfigSelector,
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Import {
    namespace: String,
    path: PathBuf,
    #[serde(default)]
    operation_id: String,
    #[serde(default)]
    plan_hash: String,
    #[serde(default = "abort")]
    conflict_policy: NacosConflictPolicy,
}

fn abort() -> NacosConflictPolicy {
    NacosConflictPolicy::Abort
}

/// A copy between two connections, which passwords.rs finds by these names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transfer {
    #[serde(flatten)]
    request: NacosConfigTransferRequest,
    #[serde(default)]
    plan_hash: String,
}

/// A namespace that was made or is gone.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    namespace: String,
    shown: bool,
}

/// A password a user was given.
#[derive(Deserialize)]
struct NewPassword {
    username: String,
    password: String,
}

/// What a draft of a connection can read, and whether that is all its sidebar would show.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reach {
    namespaces: Vec<NacosNamespaceInfo>,
    complete: bool,
}

/// Where the replacements made on a connection are kept: with its secrets, because they have
/// the contents of configurations in them. The one of this name lists the others.
const REPLACEMENTS: &str = "viva_nacos_replacements";

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    macro_rules! core {
        ($function:ident, $body:ty) => {
            with(params, |request: On<$body>| {
                let (id, body) = request.body()?;
                session.run(move |state| async move { nacos::$function(&state, &id, body).await })
            })
        };
        ($function:ident) => {
            with(params, |request: On<Value>| {
                session.run(move |state| async move { nacos::$function(&state, &request.connection_id).await })
            })
        };
    }
    match method {
        "nacos.info" => with(params, |request: On<bool>| {
            session.run(move |state| async move {
                nacos::nacos_test_connection_core(&state, &request.connection_id, request.body.unwrap_or_default())
                    .await
            })
        }),
        "nacos.sidebar" => core!(nacos_sidebar_snapshot_core),
        "nacos.namespaces" => core!(nacos_list_namespaces_core),
        "nacos.createNamespace" => core!(nacos_create_namespace_core, NacosNamespaceCreate),
        "nacos.updateNamespace" => core!(nacos_update_namespace_core, NacosNamespaceUpdate),
        "nacos.deleteNamespace" => core!(nacos_delete_namespace_core, String),
        "nacos.configs" => core!(nacos_list_configs_core, NacosConfigQuery),
        "nacos.config" => core!(nacos_get_config_core, NacosConfigKey),
        "nacos.publish" => core!(nacos_publish_config_core, NacosConfigUpsert),
        "nacos.delete" => core!(nacos_delete_config_core, NacosConfigKey),
        "nacos.history" => core!(nacos_list_config_history_core, NacosConfigHistoryQuery),
        "nacos.version" => core!(nacos_get_config_history_core, NacosConfigHistoryKey),
        "nacos.rollback" => core!(nacos_rollback_config_core, NacosConfigRollbackRequest),
        "nacos.search" => with(params, |request| session.search_nacos(request)),
        "nacos.captcha" => core!(nacos_get_rnacos_console_captcha_core),
        "nacos.consoleLogin" => core!(nacos_login_rnacos_console_core, Option<String>),
        "nacos.services" => core!(nacos_list_services_core, NacosServiceQuery),
        "nacos.service" => core!(nacos_get_service_core, NacosServiceQuery),
        "nacos.createService" => core!(nacos_create_service_core, NacosServiceUpsert),
        "nacos.updateService" => core!(nacos_update_service_core, NacosServiceUpsert),
        "nacos.deleteService" => core!(nacos_delete_service_core, NacosServiceQuery),
        "nacos.instances" => core!(nacos_list_instances_core, NacosInstanceQuery),
        "nacos.updateInstance" => core!(nacos_update_instance_core, NacosInstanceUpdateRequest),
        "nacos.registerInstance" => core!(nacos_register_instance_core, NacosInstanceRegistration),
        "nacos.deregisterInstance" => core!(nacos_deregister_instance_core, NacosInstanceRef),
        "nacos.dashboard" => core!(nacos_get_dashboard_core, NacosDashboardQuery),
        "nacos.users" => core!(nacos_list_users_core, NacosUserQuery),
        "nacos.createUser" => core!(nacos_create_user_core, NacosUserCreate),
        "nacos.updateUser" => core!(nacos_update_user_core, NacosUserUpdate),
        "nacos.deleteUser" => core!(nacos_delete_user_core, String),
        "nacos.roles" => core!(nacos_list_role_bindings_core, NacosRoleQuery),
        "nacos.assignRole" => core!(nacos_assign_role_core, NacosRoleBinding),
        "nacos.removeRole" => core!(nacos_remove_role_core, NacosRoleBinding),
        "nacos.access" => core!(nacos_access_snapshot_core),
        "nacos.changeAccess" => core!(nacos_start_access_operation_core, NacosAccessOperationRequest),
        "nacos.retryAccess" => core!(nacos_retry_access_operation_core, NacosAccessOperationRetry),
        "nacos.accessOperation" => with(params, |request: On<String>| {
            let (id, operation) = request.body()?;
            session
                .run(move |state| async move { nacos::nacos_get_access_operation_core(&state, &id, &operation).await })
        }),
        "nacos.undoAccess" => with(params, |request: On<String>| {
            let (id, operation) = request.body()?;
            session
                .run(move |state| async move { nacos::nacos_undo_access_operation_core(&state, &id, &operation).await })
        }),
        "nacos.scope" => with(params, |request: On<Scope>| {
            let (id, scope) = request.body()?;
            session.scope_namespace(&id, &scope)
        }),
        "nacos.ownPassword" => with(params, |request: On<NewPassword>| {
            let (id, new) = request.body()?;
            session.own_password(id, new)
        }),
        "nacos.draftNamespaces" => with(params, |draft| session.draft_namespaces(draft)),
        "nacos.replaceHistory" => with(params, |request: On<Value>| session.replacements(request.connection_id)),
        "nacos.keepReplace" => with(params, |request: On<Value>| {
            let (id, batch) = request.body()?;
            session.keep_replacement(id, batch)
        }),
        "nacos.dropReplace" => with(params, |request: On<String>| {
            let (id, batch) = request.body()?;
            session.drop_replacement(id, batch)
        }),
        "nacos.export" => with(params, |request: On<Export>| {
            let (id, export) = request.body()?;
            session.run(move |state| async move {
                batch::nacos_export_config_archive_core(&state, &id, export.selector, &export.path).await
            })
        }),
        "nacos.previewImport" => with(params, |request: On<Import>| {
            let (id, import) = request.body()?;
            session.run(move |state| async move {
                batch::nacos_preview_config_import_core(&state, &id, &import.namespace, &import.path).await
            })
        }),
        "nacos.import" => with(params, |request: On<Import>| {
            let (id, import) = request.body()?;
            session.run(move |state| async move {
                batch::nacos_apply_config_import_core(
                    &state,
                    &id,
                    &import.namespace,
                    &import.path,
                    &import.operation_id,
                    &import.plan_hash,
                    &import.conflict_policy,
                )
                .await
            })
        }),
        "nacos.previewTransfer" => with(params, |transfer: Transfer| {
            session.run(move |state| async move {
                batch::nacos_preview_config_transfer_core(&state, &transfer.request).await
            })
        }),
        "nacos.transfer" => with(params, |transfer: Transfer| {
            session.run(move |state| async move {
                batch::nacos_apply_config_transfer_core(&state, &transfer.request, &transfer.plan_hash).await
            })
        }),
        "nacos.validate" => script("validate", params),
        "nacos.diff" => script("diff", params),
        "nacos.draft" => script("draft", params),
        "nacos.replacePlan" => script("replacePlan", params),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// Whether a method asks the server of a connection.
pub(crate) fn connects(method: &str) -> bool {
    const LOCAL: &[&str] = &[
        "validate",
        "diff",
        "draft",
        "replacePlan",
        "scope",
        "draftNamespaces",
        "replaceHistory",
        "keepReplace",
        "dropReplace",
    ];
    method.strip_prefix("nacos.").is_some_and(|name| !LOCAL.contains(&name))
}

fn script(function: &'static str, params: &str) -> Result<Box<RawValue>, String> {
    let reply = ask(&SCRIPT, function, params.into())?;
    RawValue::from_string(reply).map_err(|error| error.to_string())
}

/// The names `public` and "" are for the same namespace.
fn same_namespace(a: &str, b: &str) -> bool {
    let public = |id: &str| id.is_empty() || id == "public";
    a == b || public(a) && public(b)
}

fn in_scope(ids: Vec<String>, scope: &Scope) -> Vec<String> {
    let mut ids: Vec<_> = ids.into_iter().filter(|id| !same_namespace(id, &scope.namespace)).collect();
    if scope.shown {
        ids.push(scope.namespace.clone());
    }
    ids
}

impl Session {
    /// Have a connection that only shows or only manages some namespaces do so with a new
    /// one too, or not any more with one that is gone. The reply is null where nothing had
    /// to be changed.
    fn scope_namespace(&self, id: &str, scope: &Scope) -> Result<Option<ConnectionSummary>, String> {
        let config = self.wait(configured(&self.state, id))?;
        let mut changes = serde_json::Map::new();
        if let Some(visible) = config.visible_databases.filter(|visible| !visible.is_empty()) {
            changes.insert("visible_databases".into(), json!(in_scope(visible, scope)));
        }
        let mut external = config.external_config.unwrap_or_default();
        let managed = external.get("managedNamespaces").cloned().map(serde_json::from_value::<Vec<String>>);
        if let Some(Ok(managed)) = managed.filter(|managed| managed.as_ref().is_ok_and(|ids| !ids.is_empty())) {
            external["managedNamespaces"] = json!(in_scope(managed, scope));
            changes.insert("external_config".into(), external);
        }
        if changes.is_empty() || !self.saved_connections()?.iter().any(|saved| saved.id == id) {
            return Ok(None);
        }
        changes.insert("id".into(), id.into());
        let draft = serde_json::from_value(json!({"config": changes})).map_err(|error| error.to_string())?;
        self.save_connection(draft).map(Some)
    }

    /// Use the new password of a user for the connection, when it connects as that user. The
    /// reply says what it is kept for: `saved`, `session`, `lost`, or null for another user.
    fn own_password(&self, id: String, new: NewPassword) -> Result<Option<&'static str>, String> {
        let config = self.wait(configured(&self.state, &id))?;
        let mut external = config.external_config.clone().unwrap_or_default();
        let mut own = false;
        for auth in ["auth", "rnacosConsoleAuth"] {
            if external[auth]["kind"] == "usernamePassword" && external[auth]["username"] == new.username.as_str() {
                external[auth]["password"] = json!(new.password);
                own = true;
            }
        }
        let primary = match &config.external_config {
            Some(external) => external["auth"]["username"] == new.username.as_str(),
            None => config.username == new.username,
        };
        if !own && !primary {
            return Ok(None);
        }
        if !config.save_password {
            let kept = self.wait(self.state.replace_nacos_session_credential(OWNER, &id, &new.username, &new.password));
            return Ok(Some(if kept.is_ok() { "session" } else { "lost" }));
        }
        let mut changes = serde_json::Map::from_iter([("id".to_string(), json!(id))]);
        if primary {
            changes.insert("password".into(), json!(new.password));
        }
        if config.external_config.is_some() {
            changes.insert("external_config".into(), external);
        }
        let draft = serde_json::from_value(json!({"config": changes})).map_err(|error| error.to_string())?;
        Ok(Some(if self.save_connection(draft).is_ok() { "saved" } else { "lost" }))
    }

    /// The namespaces a draft can read. It looks for them anew, and not only for those the
    /// connection was limited to before.
    fn draft_namespaces(&self, draft: ConnectionDraft) -> Result<Reach, String> {
        self.run(move |state| async move {
            let mut config = draft.resolved(&state).await?;
            config.visible_databases = None;
            if let Some(external) = config.external_config.as_mut().and_then(Value::as_object_mut) {
                external.remove("managedNamespaces");
                external.insert("namespaceDiscovery".into(), "automatic".into());
            }
            probe(&state, config, async |state, id| {
                let namespaces = nacos::nacos_list_namespaces_core(state, id).await?;
                let shown = nacos::nacos_sidebar_snapshot_core(state, id).await.map(|snapshot| snapshot.namespaces);
                let has = |all: &[NacosNamespaceInfo], id: &str| all.iter().any(|n| same_namespace(&n.namespace, id));
                let complete = shown.is_ok_and(|shown| {
                    shown.iter().all(|n| has(&namespaces, &n.namespace))
                        && namespaces.iter().all(|n| has(&shown, &n.namespace))
                });
                Ok(Reach { namespaces, complete })
            })
            .await
        })
    }

    /// The replacements made on a connection, the last one first.
    fn replacements(&self, id: String) -> Result<Vec<Value>, String> {
        self.run(move |state| async move {
            let mut found = Vec::new();
            for batch in kept_replacements(&state, &id).await?.iter().rev() {
                if let Some(text) = state.storage.get_secret(&id, &format!("{REPLACEMENTS}.{batch}")).await? {
                    found.push(serde_json::from_str(&text).map_err(|error| error.to_string())?);
                }
            }
            Ok(found)
        })
    }

    fn keep_replacement(&self, id: String, batch: Value) -> Result<(), String> {
        self.run(move |state| async move {
            let name = batch["id"].as_str().filter(|name| !name.is_empty()).ok_or("The replacement has no ID")?;
            state.storage.set_secret(&id, &format!("{REPLACEMENTS}.{name}"), &batch.to_string()).await?;
            let mut kept = kept_replacements(&state, &id).await?;
            if !kept.iter().any(|known| known == name) {
                kept.push(name.into());
                state.storage.set_secret(&id, REPLACEMENTS, &json!(kept).to_string()).await?;
            }
            Ok(())
        })
    }

    fn drop_replacement(&self, id: String, name: String) -> Result<(), String> {
        self.run(move |state| async move {
            let mut kept = kept_replacements(&state, &id).await?;
            kept.retain(|known| *known != name);
            state.storage.set_secret(&id, REPLACEMENTS, &json!(kept).to_string()).await?;
            state.storage.delete_secret(&id, &format!("{REPLACEMENTS}.{name}")).await
        })
    }

    /// Search the contents of configurations in a task, which tells the matches as they
    /// are found and at its end the whole result.
    fn search_nacos(&self, request: On<NacosContentSearchRequest>) -> Result<String, String> {
        let (id, search) = request.body()?;
        self.start(move |state, task| async move {
            let operation = search.operation_id.clone();
            let found = nacos::nacos_search_config_content_core(&state, &id, search, |progress| {
                task.tell(&json!({"progress": progress}));
                async {}
            });
            let stop = async || {
                nacos::nacos_cancel_operation_core(&operation);
            };
            let result = task.until_cancelled(found, stop).await?;
            task.tell(&json!({"result": result}));
            Ok(())
        })
    }
}

async fn kept_replacements(state: &AppState, id: &str) -> Result<Vec<String>, String> {
    let kept = state.storage.get_secret(id, REPLACEMENTS).await?;
    kept.map_or(Ok(Vec::new()), |text| serde_json::from_str(&text).map_err(|error| error.to_string()))
}

/// Keep the passwords of a connection for this run that the user did not want to save.
pub(crate) fn remember_passwords(state: &AppState, config: &ConnectionConfig) {
    let passwords = take_transient_passwords(&mut config.clone()); // none when they are saved
    for (purpose, password) in
        [(NACOS_PRIMARY_SESSION_PASSWORD, passwords.primary), (NACOS_CONSOLE_SESSION_PASSWORD, passwords.console)]
    {
        if let Some(password) = password {
            state.session_credentials.set_for_purpose(OWNER, &config.id, purpose, &password);
        }
    }
}

/// Test a connection to Nacos, with the namespaces it is limited to. It is None for another
/// kind of connection.
pub(crate) async fn test(state: &AppState, id: &str) -> Result<Option<DatabaseConnectionInfo>, String> {
    let config = configured(state, id).await?;
    if config.db_type != DatabaseType::Nacos {
        return Ok(None);
    }
    let admin = state.nacos_admin_config_for_connection(id, &config).await?;
    let info =
        state.nacos_registry.build_transient_config(admin).await?.test_connection_with_scope_validation().await?;
    Ok(Some(nacos::database_info_from_connection(&info).unwrap_or_default()))
}

/// The namespaces a connection can read, by the names production safeguards know them under.
pub(crate) async fn namespace_ids(state: &AppState, id: &str) -> Result<Vec<String>, String> {
    let named = |n: NacosNamespaceInfo| if n.namespace.is_empty() { "public".to_string() } else { n.namespace };
    Ok(nacos::nacos_list_namespaces_core(state, id).await?.into_iter().map(named).collect())
}

/// What the application shows of a connection to Nacos beside what every connection has, as
/// JSON. It has no secrets.
pub(crate) fn look(config: &ConnectionConfig) -> Option<String> {
    if config.db_type != DatabaseType::Nacos {
        return None;
    }
    const SHOWN: &[&str] = &[
        "implementation",
        "versionMode",
        "apiPlane",
        "serverAddr",
        "contextPath",
        "consoleUrl",
        "rnacosConsoleAddr",
        "defaultConfigGroup",
    ];
    let external = config.external_config.as_ref().and_then(Value::as_object);
    let mut look: serde_json::Map<String, Value> =
        SHOWN.iter().filter_map(|name| Some((name.to_string(), external?.get(*name)?.clone()))).collect();
    look.insert("visible".into(), json!(config.visible_databases));
    Some(Value::Object(look).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn the_script_is_made_from_the_sources_as_they_are() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let header: Vec<_> = SOURCE.lines().map_while(|line| line.strip_prefix("// ")).collect();
        let [_, hash, sources @ ..] = header.as_slice() else { panic!("the script has no header") };
        let mut found = Sha256::new();
        for source in sources {
            found.update(std::fs::read(root.join(source)).unwrap());
        }
        let found = format!("sha256 {:x}", found.finalize());
        assert_eq!(*hash, found, "The web client's Nacos code has changed: run crates/dbx-viva-ffi/js/build-nacos.mjs");
    }

    #[test]
    fn configurations_are_checked_as_in_the_web_client() {
        let problems = |text: &str, format: &str| -> Vec<(u64, String)> {
            let reply = script("validate", &json!({"text": text, "format": format}).to_string()).unwrap();
            let found: Vec<Value> = serde_json::from_str(reply.get()).unwrap();
            found.iter().map(|p| (p["line"].as_u64().unwrap(), p["message"].as_str().unwrap().into())).collect()
        };
        assert_eq!(problems("a: 1\na: 2\n", "yaml"), [(2, "Duplicate mapping key: a".into())]);
        assert_eq!(problems("{\"a\": 1,}", "json"), [(1, "Trailing comma is not allowed in JSON".into())]);
        assert_eq!(problems("<p>\n<div></p>", "html"), [(2, "Invalid HTML syntax: expected closing tag 'div'".into())]);
        assert_eq!(problems("<a><b></a>", "xml").len(), 1);
        assert_eq!(problems("x = ", "toml").len(), 1);
        assert_eq!(problems("a=\\u12", "properties").len(), 1);
        for (text, format) in [("a:\n  - b\n---\nc: 1", "yaml"), ("{", "text"), ("<a/>", "xml"), ("x = 1", "toml")] {
            assert_eq!(problems(text, format), [], "{format}");
        }
    }

    #[test]
    fn a_replacement_is_kept_until_it_is_dropped() {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-nacos-{}", std::process::id()));
        let options = json!({"stateDir": state_dir, "connections": []});
        let session = Session::open(serde_json::from_value(options).unwrap()).unwrap();
        let ids = |session: &Session| -> Vec<String> {
            let found = session.replacements("a".into()).unwrap();
            found.iter().map(|batch| format!("{}{}", batch["id"].as_str().unwrap(), batch["n"])).collect()
        };
        assert!(ids(&session).is_empty());
        for (id, n) in [("x", 1), ("y", 1), ("x", 2)] {
            session.keep_replacement("a".into(), json!({"id": id, "n": n})).unwrap();
        }
        assert_eq!(ids(&session), ["y1", "x2"]);
        session.drop_replacement("a".into(), "y".into()).unwrap();
        assert_eq!(ids(&session), ["x2"]);
        assert!(session.keep_replacement("a".into(), json!({})).is_err());
        drop(session);
        std::fs::remove_dir_all(state_dir).unwrap();
    }

    #[test]
    fn a_new_namespace_joins_those_that_show() {
        let ids = |ids: &[&str], namespace: &str, shown| {
            in_scope(ids.iter().map(|id| id.to_string()).collect(), &Scope { namespace: namespace.into(), shown })
        };
        assert_eq!(ids(&["", "a"], "b", true), ["", "a", "b"]);
        assert_eq!(ids(&["", "a"], "public", true), ["a", "public"]);
        assert_eq!(ids(&["", "a"], "a", false), [""]);
    }

    #[test]
    fn two_versions_are_laid_beside_each_other() {
        let versions = json!({"before": "a\nb\nc\n", "after": "a\nbx\nc\nd\n", "rows": [1, 3]}).to_string();
        let rows: Vec<Value> = serde_json::from_str(script("diff", &versions).unwrap().get()).unwrap();
        let kinds: Vec<_> = rows.iter().map(|row| (row["leftType"].as_str(), row["rightType"].as_str())).collect();
        let of = |left, right| (Some(left), Some(right));
        assert_eq!(
            kinds,
            [of("equal", "equal"), of("modify", "modify"), of("equal", "equal"), of("padding", "insert")]
        );
        let draft: String = serde_json::from_str(script("draft", &versions).unwrap().get()).unwrap();
        assert_eq!(draft, "a\nbx\nc\nd\n");
    }
}
