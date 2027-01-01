//! The keys of Consul, etcd and ZooKeeper, as the web server's routes of these have them.

use dbx_core::agent_kv::{
    KvDeleteOptions, KvDeleteResponse, KvGetOptions, KvGetResponse, KvHistoryRequest, KvHistoryResponse,
    KvListPrefixResponse, KvPutOptions, KvPutResponse, KvRangeOptions, KvRenameRequest, KvRenameResponse, KvValue,
    kv_delete_core, kv_delete_core_with_options, kv_get_core, kv_get_core_with_options, kv_history_core,
    kv_list_prefix_core_with_options, kv_list_prefix_core_with_range_options, kv_put_core_with_options, kv_rename_core,
    kv_supports_ttl_core,
};
use dbx_core::connection::AppState;
use dbx_core::consul::{consul_delete_core, consul_get_core, consul_list_prefix_core, consul_put_core};
use dbx_core::models::connection::DatabaseType;
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::methods::with;
use crate::session::{Session, configured};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct List {
    connection_id: String,
    prefix: String,
    limit: usize,
    continuation: Option<String>,
    #[serde(flatten)]
    range: KvRangeOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Get {
    connection_id: String,
    key: String,
    #[serde(flatten)]
    options: KvGetOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Put {
    connection_id: String,
    key: String,
    value: KvValue,
    options: KvPutOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delete {
    connection_id: String,
    key: String,
    #[serde(flatten)]
    options: KvDeleteOptions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rename {
    connection_id: String,
    #[serde(flatten)]
    request: KvRenameRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    connection_id: String,
    #[serde(flatten)]
    request: KvHistoryRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    connection_id: String,
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "kv.list" => with(params, |request| session.kv_list(request)),
        "kv.get" => with(params, |request| session.kv_get(request)),
        "kv.put" => with(params, |request| session.kv_put(request)),
        "kv.delete" => with(params, |request| session.kv_delete(request)),
        "kv.copy" => with(params, |request| session.kv_copy(request)),
        "kv.rename" => with(params, |request| session.kv_rename(request)),
        "kv.history" => with(params, |request| session.kv_history(request)),
        "kv.yaml" => with(params, |text: String| Ok(yaml_problem(&text))),
        "kv.supportsTtl" => with(params, |request| session.kv_supports_ttl(request)),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

async fn is_consul(state: &AppState, id: &str) -> Result<bool, String> {
    Ok(configured(state, id).await?.db_type == DatabaseType::Consul)
}

/// What is wrong with a text that should be YAML, in any of its documents.
fn yaml_problem(text: &str) -> Option<String> {
    serde_yaml_ng::Deserializer::from_str(text)
        .find_map(|document| serde_yaml_ng::Value::deserialize(document).err())
        .map(|error| error.to_string())
}

/// Whether the keys are nodes of a tree, which the server lists level by level.
async fn is_tree(state: &AppState, id: &str) -> Result<bool, String> {
    Ok(configured(state, id).await?.db_type == DatabaseType::ZooKeeper)
}

pub(crate) async fn ensure_writable(state: &AppState, id: &str, action: &str) -> Result<(), String> {
    match dbx_core::query::connection_readonly_name(state, id).await {
        Some(name) => {
            Err(format!("Read-only mode: connection '{name}' has read-only protection enabled. {action} blocked."))
        }
        None => Ok(()),
    }
}

impl Session {
    fn kv_list(&self, list: List) -> Result<KvListPrefixResponse, String> {
        self.run(move |state| async move {
            let List { connection_id: id, prefix, limit, continuation, range } = list;
            let continuation = continuation.as_deref();
            if is_consul(&state, &id).await? {
                return consul_list_prefix_core(&state, &id, &prefix, limit, continuation).await;
            }
            if is_tree(&state, &id).await? {
                return kv_list_prefix_core_with_options(&state, &id, &prefix, limit, continuation, Some(false)).await;
            }
            kv_list_prefix_core_with_range_options(&state, &id, &prefix, limit, continuation, range).await
        })
    }

    fn kv_get(&self, get: Get) -> Result<KvGetResponse, String> {
        self.run(move |state| async move {
            if is_consul(&state, &get.connection_id).await? {
                return consul_get_core(&state, &get.connection_id, &get.key).await;
            }
            if is_tree(&state, &get.connection_id).await? {
                return kv_get_core(&state, &get.connection_id, &get.key).await;
            }
            kv_get_core_with_options(&state, &get.connection_id, &get.key, get.options).await
        })
    }

    fn kv_put(&self, put: Put) -> Result<KvPutResponse, String> {
        self.run(move |state| async move {
            ensure_writable(&state, &put.connection_id, "Put").await?;
            if is_consul(&state, &put.connection_id).await? {
                return consul_put_core(&state, &put.connection_id, &put.key, put.value, put.options).await;
            }
            kv_put_core_with_options(&state, &put.connection_id, &put.key, put.value, put.options).await
        })
    }

    fn kv_delete(&self, delete: Delete) -> Result<KvDeleteResponse, String> {
        self.run(move |state| async move {
            ensure_writable(&state, &delete.connection_id, "Delete").await?;
            if is_consul(&state, &delete.connection_id).await? {
                return consul_delete_core(&state, &delete.connection_id, &delete.key, delete.options).await;
            }
            if is_tree(&state, &delete.connection_id).await? {
                return kv_delete_core(&state, &delete.connection_id, &delete.key).await;
            }
            kv_delete_core_with_options(&state, &delete.connection_id, &delete.key, delete.options).await
        })
    }

    fn kv_rename(&self, rename: Rename) -> Result<KvRenameResponse, String> {
        self.run(move |state| async move {
            ensure_writable(&state, &rename.connection_id, "Rename").await?;
            let (id, request) = (rename.connection_id, rename.request);
            if is_consul(&state, &id).await? {
                let revision = request.expected_mod_revision;
                crate::consul::rename(&state, &id, &request.key, &request.new_key, revision, false).await?;
                return Ok(KvRenameResponse { renamed: true, revision: None });
            }
            kv_rename_core(&state, &id, request).await
        })
    }

    /// Give the value and the flags of a key of Consul to another key.
    fn kv_copy(&self, copy: Rename) -> Result<(), String> {
        self.run(move |state| async move {
            let (id, request) = (copy.connection_id, copy.request);
            let revision = request.expected_mod_revision;
            crate::consul::rename(&state, &id, &request.key, &request.new_key, revision, true).await
        })
    }

    fn kv_history(&self, history: History) -> Result<KvHistoryResponse, String> {
        self.run(move |state| async move { kv_history_core(&state, &history.connection_id, history.request).await })
    }

    fn kv_supports_ttl(&self, connection: Connection) -> Result<bool, String> {
        self.run(move |state| async move { kv_supports_ttl_core(&state, &connection.connection_id).await })
    }
}

#[cfg(test)]
mod tests {
    use super::yaml_problem;

    #[test]
    fn yaml_is_checked_in_every_document() {
        assert_eq!(yaml_problem("a: 1\nb: [x, y]\n---\nc: {d: e}\n"), None);
        assert_eq!(yaml_problem(""), None);
        assert!(yaml_problem("a: 1\n---\nb: [x\nc: 2\n").is_some());
        assert!(yaml_problem("a: b: c").is_some());
    }
}
