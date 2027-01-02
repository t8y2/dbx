//! The password of a connection that does not have one when it is needed: because the
//! user chose not to save it, because none was given, or because it has expired. The
//! call that needs the connection waits for the user.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use uuid::Uuid;

use crate::connections::{ConnectionDraft, OWNER, store};
use crate::prompts::Event;
use crate::session::{Session, configured};

/// The error of a call whose question the user dismissed.
const CANCELLED: &str = "Connection attempt cancelled";

/// Methods that open a connection the user is looking at, as those of Redis and of message queues do.
const OPENING: &[&str] = &[
    "query.run",
    "query.count",
    "graph.expand",
    "graph.changeProperty",
    "tree.databases",
    "tree.schemas",
    "tree.linked",
    "connections.planAttachment",
    "connections.copyFile",
    "connections.connect",
    "connections.reconnect",
    "table.open",
    "table.rows",
    "table.overview",
    "table.structure",
    "table.values",
    "table.distinct",
    "table.alter",
    "oracle.read",
    "oracle.ask",
    "oracle.plan",
    "oracle.apply",
    "explain.run",
    "export.tables",
    "import.preview",
    "import.previewTable",
    "import.previewRows",
    "transfer.objects",
    "tables.write",
    "transfer.preview",
    "search.tables",
    "search.table",
    "search.structure",
    "objects.list",
    "objects.databases",
    "roles.list",
    "admin.charsets",
    "roles.granted",
    "mongo.change",
    "mongo.dumpCatalog",
    "mongo.changeIndex",
    "mongo.indexes",
    "mongo.page",
    "mongo.count",
    "mongo.buckets",
    "mongo.changeBucket",
    "mongo.files",
    "mongo.deleteFile",
    "mongo.save",
    "server.status",
    "server.sessions",
    "compare.version",
    "compare.names",
    "compare.columns",
    "compare.definitions",
    "compare.deploy",
];

/// Methods that start a task which opens one. The task tells its errors when this call is
/// long over, so the connection is opened before it starts.
const STARTING: &[&str] = &[
    "export.inserts",
    "export.run",
    "export.table",
    "export.databases",
    "import.run",
    "mongo.export",
    "mongo.import",
    "mongo.dump",
    "mongo.restore",
    "mongo.uploadFile",
    "mongo.downloadFiles",
    "sqlFile.run",
    "result.transfer",
    "tables.copy",
    "docs.dictionary",
    "transfer.run",
    "compare.schemas",
    "compare.data",
    "compare.sync",
];

/// Methods that would open one on their own, to complete what is typed. A method that
/// opens one is passive too when its caller is, which sets `passive`.
const PASSIVE: &[&str] = &[
    "editor.objects",
    "editor.columns",
    "editor.diagnostics",
    "quick.tables",
    "quick.columns",
    "quick.sources",
    "mongo.suggest",
];

#[derive(Default)]
pub(crate) struct Passwords {
    /// One question at a time. The next call for the same connection finds the answer.
    asking: AsyncMutex<()>,
    waiting: Mutex<HashMap<String, oneshot::Sender<Option<Typed>>>>,
    /// The connections the user opened without a password.
    without: Mutex<HashSet<String>>,
    dismissed: Mutex<HashMap<String, u64>>,
    /// Why the servers that turned a login away did so, until the user connects again.
    refused: Mutex<HashMap<String, String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PasswordQuestion {
    id: String,
    connection_id: String,
    connection: String,
    username: String,
    /// The password has expired, and the server wants a new one.
    expired: bool,
    saves: bool,
}

#[derive(Deserialize)]
pub(crate) struct Typed {
    password: String,
    /// Save it with the connection.
    remember: bool,
}

#[derive(Deserialize)]
pub(crate) struct TypedAnswer {
    id: String,
    /// None when the user dismissed the question.
    answer: Option<Typed>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewPassword {
    #[serde(default)]
    connection_id: String,
    /// Of a connection that is not saved.
    #[serde(default)]
    draft: Option<ConnectionDraft>,
    new_password: String,
}

/// The connections the parameters of a method name, each once.
fn connections(params: &Value) -> Vec<String> {
    let requests = match params {
        Value::Array(requests) => requests.as_slice(),
        _ if params["request"].is_object() => std::slice::from_ref(&params["request"]),
        _ => std::slice::from_ref(params),
    };
    let mut ids: Vec<String> = Vec::new();
    for request in requests {
        let named = ["connectionId", "sourceConnectionId", "targetConnectionId"].map(|name| request[name].as_str());
        let sides = ["source", "target"].map(|side| request[side]["connectionId"].as_str());
        let named: Vec<_> = named.into_iter().chain(sides).flatten().collect();
        let named = if named.is_empty() { request["id"].as_str().into_iter().collect() } else { named };
        for id in named {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.into());
            }
        }
    }
    ids
}

fn expired(config: &ConnectionConfig, error: &str) -> bool {
    let error = error.to_lowercase();
    config.db_type == DatabaseType::Mysql
        && [
            "error 1862",
            "(1862)",
            "error 1820",
            "(1820)",
            "er_must_change_password",
            "your password has expired",
            "you must reset your password using alter user",
            "you must set password before executing this statement",
        ]
        .iter()
        .any(|sign| error.contains(sign))
}

fn lacks_password(config: &ConnectionConfig, error: &str) -> bool {
    let error = error.to_lowercase();
    config.password.is_empty()
        && match config.db_type {
            DatabaseType::Mysql => error.contains("access denied for user") && error.contains("using password: no"),
            DatabaseType::Nacos => !config.save_password && error.contains("nacos_error[authfailed]"),
            DatabaseType::Sqlite => error.contains("selected file is not a valid sqlite database file"),
            _ => false,
        }
}

/// Whether a server would turn the next login away for the same reason, as
/// `connectionHealth.ts` has it. To try on without the user can lock the account.
fn refuses_login(config: &ConnectionConfig, error: &str) -> bool {
    let error = error.to_lowercase();
    let numbered = |codes: &[&str], before: &[&str]| {
        let marks = codes.iter().flat_map(|code| before.iter().map(move |before| format!("{before}{code}")));
        marks
            .into_iter()
            .any(|mark| error.split(&mark).skip(1).any(|rest| !rest.starts_with(|c: char| c.is_ascii_digit())))
    };
    match config.db_type {
        // The text is in the language of the server.
        DatabaseType::SqlServer => {
            let codes = ["4060", "18452", "18456", "18470", "18486", "18487", "18488", "18489"];
            error.contains("(code:") && numbered(&codes, &["(code: "])
        }
        DatabaseType::Mysql => {
            let codes = [
                "1040", "1043", "1044", "1045", "1129", "1130", "1203", "1226", "1251", "1524", "1698", "1820", "1862",
                "3118", "3159",
            ];
            numbered(&codes, &["error ", "errno ", "("]) || error.contains("access denied")
        }
        _ => [
            "access denied",
            "account is locked",
            "password authentication failed",
            "28p01",
            "no pg_hba.conf entry",
            "is not permitted to log in",
            "too many clients already",
            "ora-01017",
            "ora-28000",
            "ora-28001",
            "invalid username/password",
            "login failed for user",
            "authentication failed",
            "invalid credentials",
            "certificate verify failed",
            "invalid peer certificate",
            "self signed certificate",
            "self-signed certificate",
            "unknown ca",
            "bad certificate",
            "certificate has expired",
            "unknown issuer",
        ]
        .iter()
        .any(|sign| error.contains(sign)),
    }
}

impl Session {
    /// Run a call. When it opens a connection that lacks its password, ask for that.
    pub(crate) fn with_login<T>(
        &self,
        method: &str,
        params: &str,
        run: impl Fn() -> Result<T, String>,
    ) -> Result<T, String> {
        let (opening, passive) = (
            OPENING.contains(&method)
                || method.starts_with("redis.")
                || method.starts_with("mq.")
                || method.starts_with("kv.")
                || crate::consul::connects(method)
                || crate::mqtt::connects(method)
                || crate::nacos::connects(method),
            PASSIVE.contains(&method),
        );
        let starting = STARTING.contains(&method);
        let read = || serde_json::from_str::<Value>(params).unwrap_or_default();
        if method == "tree.disconnect" {
            for id in connections(&read()) {
                self.passwords.without.lock().unwrap().remove(&id);
                self.state.session_credentials.clear_connection(&id);
            }
        }
        if method == "connections.save" {
            self.passwords.refused.lock().unwrap().clear(); // another login may be right
        }
        if !opening && !starting && !passive {
            return run();
        }
        let params = read();
        if starting && params["rows"].is_array() {
            return run(); // it writes what is in memory
        }
        let (ids, passive) = (connections(&params), passive || params["passive"] == true);
        for id in &ids {
            let mut refused = self.passwords.refused.lock().unwrap();
            if !passive {
                refused.remove(id);
            } else if let Some(error) = refused.get(id) {
                return Err(error.clone());
            }
            drop(refused);
        }
        let result = self.reached(&ids, passive, starting, run);
        if let Err(error) = &result {
            for id in &ids {
                self.note_refusal(id, error);
            }
        }
        result
    }

    /// Keep in mind that a server does not let the user in.
    fn note_refusal(&self, id: &str, error: &str) {
        let refused = self.wait(async {
            let config = configured(&self.state, id).await.ok()?;
            (refuses_login(&config, error) && !self.state.is_connection_open(id).await).then_some(())
        });
        if refused.is_some() {
            self.passwords.refused.lock().unwrap().insert(id.into(), error.into());
        }
    }

    fn reached<T>(
        &self,
        ids: &[String],
        passive: bool,
        starting: bool,
        run: impl Fn() -> Result<T, String>,
    ) -> Result<T, String> {
        for id in ids {
            self.log_in(id, passive)?;
            if starting {
                self.retry(id, || self.reach(id))?;
            }
        }
        match ids {
            _ if passive || starting => run(),
            [id] => self.retry(id, run),
            ids => {
                for id in ids {
                    self.retry(id, || self.reach(id))?;
                }
                run()
            }
        }
    }

    /// Run what needs a connection, and once more with another password when it fails for
    /// the lack of one.
    fn retry<T>(&self, id: &str, run: impl Fn() -> Result<T, String>) -> Result<T, String> {
        let result = run();
        let Err(error) = &result else {
            return result;
        };
        let Ok(config) = self.wait(configured(&self.state, id)) else {
            return result;
        };
        let renew = expired(&config, error);
        if !renew && !lacks_password(&config, error) {
            return result;
        }
        let typed = self.ask(&config, renew)?;
        self.wait(self.take(config, &typed))?;
        run()
    }

    fn reach(&self, id: &str) -> Result<(), String> {
        let id = id.to_string();
        self.run(move |state| async move { state.get_or_create_pool(&id, None).await.map(|_| ()) })
    }

    /// Ask for a password that is not saved, and connect with it once to see that it is
    /// right. A wrong one is forgotten, so that the next call asks again.
    fn log_in(&self, id: &str, passive: bool) -> Result<(), String> {
        let before = self.dismissals(id);
        let needed = || {
            let config = self.wait(configured(&self.state, id)).ok()?;
            let known = config.save_password
                || !config.password.is_empty()
                || self.state.session_credentials.has(OWNER, id)
                || self.passwords.without.lock().unwrap().contains(id);
            (!known).then_some(config)
        };
        if needed().is_none() {
            return Ok(());
        }
        if passive {
            return Err("The connection needs its password".into());
        }
        let _asking = self.wait(self.passwords.asking.lock());
        let Some(config) = needed() else {
            return Ok(());
        };
        if self.dismissals(id) != before {
            return Err(CANCELLED.into()); // while this call waited for its turn
        }
        let mut typed = self.ask(&config, false)?;
        self.keep_for_session(id, &typed.password);
        let mut result = self.reach(id);
        if let Err(error) = &result
            && expired(&config, error)
        {
            typed = self.ask(&config, true)?;
            self.keep_for_session(id, &typed.password);
            result = self.reach(id);
        }
        if let Err(error) = result {
            self.state.session_credentials.clear_connection(id);
            self.passwords.without.lock().unwrap().remove(id);
            return Err(error);
        }
        if typed.remember { self.wait(self.take(config, &typed)) } else { Ok(()) }
    }

    fn dismissals(&self, id: &str) -> u64 {
        self.passwords.dismissed.lock().unwrap().get(id).copied().unwrap_or_default()
    }

    fn keep_for_session(&self, id: &str, password: &str) {
        self.state.session_credentials.set(OWNER, id, password);
        if password.is_empty() {
            self.passwords.without.lock().unwrap().insert(id.into());
        }
    }

    fn ask(&self, config: &ConnectionConfig, expired: bool) -> Result<Typed, String> {
        let (answer, answered) = oneshot::channel();
        let id = Uuid::new_v4().to_string();
        self.passwords.waiting.lock().unwrap().insert(id.clone(), answer);
        let question = PasswordQuestion {
            id,
            connection_id: config.id.clone(),
            connection: config.name.clone(),
            username: config.username.clone(),
            expired,
            saves: config.save_password,
        };
        if !self.prompts.tell(Event::Password(question)) {
            return Err("The connection needs its password".into());
        }
        // A question of a session that is closing is dropped, which dismisses it.
        let typed = self.wait(answered).unwrap_or_default();
        typed.ok_or_else(|| {
            *self.passwords.dismissed.lock().unwrap().entry(config.id.clone()).or_default() += 1;
            CANCELLED.into()
        })
    }

    /// Use a password, and save it when the user wants that.
    async fn take(&self, mut config: ConnectionConfig, typed: &Typed) -> Result<(), String> {
        let saved = config.save_password;
        config.password = typed.password.clone();
        if typed.remember {
            config.save_password = true;
            return store(&self.state, &[config]).await;
        }
        if saved {
            let id = config.id.clone();
            self.state.configs.write().await.insert(id.clone(), config);
            return self.state.remove_connection_pools_detached_checked(&id).await;
        }
        self.keep_for_session(&config.id, &typed.password);
        Ok(())
    }

    pub(crate) fn answer_password(&self, answer: TypedAnswer) -> Result<(), String> {
        if let Some(waiting) = self.passwords.waiting.lock().unwrap().remove(&answer.id) {
            let _ = waiting.send(answer.answer);
        }
        Ok(())
    }

    /// Dismiss every question, for a session that is closing.
    pub(crate) fn dismiss_passwords(&self) {
        self.passwords.waiting.lock().unwrap().clear();
    }

    /// Give an account a new password on its server, in place of an expired one.
    pub(crate) fn change_password(&self, request: NewPassword) -> Result<(), String> {
        self.run(move |state| async move {
            let config = match request.draft {
                Some(draft) => draft.resolved(&state).await?,
                None => configured(&state, &request.connection_id).await?,
            };
            state.change_expired_password(&config, &request.new_password, Some(OWNER)).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(fields: Value) -> ConnectionConfig {
        let mut config = json!({
            "id": "a", "name": "A", "db_type": "mysql", "host": "h", "port": 3306, "username": "u", "password": "",
            "database": null,
        });
        config.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        serde_json::from_value(config).unwrap()
    }

    #[test]
    fn only_mysql_passwords_expire_in_words_we_know() {
        let error = "ERROR HY000 (1862): Your password has expired.";
        assert!(expired(&config(json!({})), error));
        assert!(!expired(&config(json!({"db_type": "postgres"})), error));
        assert!(!expired(&config(json!({})), "Access denied"));
    }

    #[test]
    fn a_server_that_refuses_the_login_is_told_from_one_that_is_away() {
        let sql = |code: u32| format!("SQL Server connection failed: 拒绝 (code: {code}, state: 1, class: 14)");
        for (kind, error, refuses) in [
            ("sqlserver", sql(18456), true),
            ("sqlserver", sql(4060), true),
            ("sqlserver", sql(184560), false),
            ("sqlserver", "SQL Server connection failed: timeout on port 18456".into(), false),
            ("mysql", "ERROR 28000 (1045): Access denied for user 'u'".into(), true),
            ("mysql", "connection refused (10450)".into(), false),
            ("postgres", "password authentication failed for user \"u\"".into(), true),
            ("oracle", "ORA-01017: invalid username/password".into(), true),
            ("oracle", "connection refused".into(), false),
        ] {
            assert_eq!(refuses_login(&config(json!({ "db_type": kind })), &error), refuses, "{error}");
        }
    }

    #[test]
    fn a_login_without_a_password_is_told_from_a_wrong_one() {
        let error = "Access denied for user 'u'@'h' (using password: NO)";
        assert!(lacks_password(&config(json!({})), error));
        assert!(!lacks_password(&config(json!({"password": "x"})), error));
        assert!(!lacks_password(&config(json!({})), "Access denied for user 'u'@'h' (using password: YES)"));
    }

    #[test]
    fn every_connection_of_a_method_is_asked_for_once() {
        let of = |params: Value| connections(&params);
        assert_eq!(of(json!({"connectionId": "a", "id": "x"})), ["a"]);
        assert_eq!(of(json!({"id": "a"})), ["a"]);
        assert_eq!(of(json!([{"connectionId": "a"}, {"connectionId": "a"}, {"connectionId": "b"}])), ["a", "b"]);
        let pair = json!({"sourceConnectionId": "a", "targetConnectionId": "b"});
        assert_eq!(of(pair.clone()), ["a", "b"]);
        assert_eq!(of(json!({"request": pair, "operationTimeoutSecs": null})), ["a", "b"]);
        assert!(of(Value::Null).is_empty());
    }

    #[test]
    fn a_call_waits_for_a_password_that_is_not_saved() {
        let state_dir = std::env::temp_dir().join(format!("dbx-viva-passwords-{}", std::process::id()));
        let config = config(json!({"db_type": "sqlite", "host": ":memory:", "port": 0, "save_password": false}));
        let options = json!({"stateDir": &state_dir, "connections": [config]});
        let session = Session::open(serde_json::from_value(options).unwrap()).unwrap();
        let params = r#"{"connectionId": "a"}"#;
        let answer = |typed: Value| {
            let Event::Password(question) = session.next_prompt().unwrap() else { panic!("another question") };
            assert!(!question.expired);
            session
                .answer_password(serde_json::from_value(json!({"id": question.id, "answer": typed})).unwrap())
                .unwrap();
        };
        std::thread::scope(|scope| {
            let call = scope.spawn(|| session.with_login("tree.databases", params, || Ok(())));
            answer(Value::Null);
            assert_eq!(call.join().unwrap(), Err(CANCELLED.to_string()));
            let call = scope.spawn(|| session.with_login("tree.databases", params, || Ok(())));
            answer(json!({"password": "", "remember": false}));
            assert_eq!(call.join().unwrap(), Ok(()));
        });
        // A task has its connection before it starts.
        let started = session.with_login("sqlFile.run", params, || Ok(()));
        assert_eq!(started, Ok(()));
        // The next one does not ask, and one after the connection was closed does.
        assert_eq!(session.with_login("query.run", params, || Ok(())), Ok(()));
        assert_eq!(session.with_login("tree.disconnect", params, || Ok(())), Ok(()));
        assert!(session.with_login("editor.objects", params, || Ok(())).is_err());
        assert!(session.with_login("tree.schemas", r#"{"connectionId": "a", "passive": true}"#, || Ok(())).is_err());
        session.close();
        let _ = std::fs::remove_dir_all(state_dir);
    }
}
