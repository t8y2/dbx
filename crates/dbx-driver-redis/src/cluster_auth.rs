use super::{RedisConnectionOpener, RedisOpenError};
use redis::{
    aio::{ConnectionLike, MultiplexedConnection},
    cluster::ClusterClientBuilder,
    cluster_async::{ClusterConnection, Connect},
    AsyncConnectionConfig, Cmd, ConnectionInfo, ErrorKind, IntoConnectionInfo, Pipeline, RedisConnectionInfo,
    RedisError, RedisFuture, Value,
};
use std::{
    collections::HashMap,
    num::NonZeroUsize,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex, OnceLock, Weak,
    },
    time::Duration,
};
use tokio::sync::{watch, Mutex as AsyncMutex};

type Registration = (Weak<ClusterAuth>, watch::Receiver<()>);
static REGISTRATIONS: LazyLock<Mutex<HashMap<String, Registration>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_REGISTRATION: AtomicU64 = AtomicU64::new(0);

pub(super) struct ClusterAuth {
    settings: RedisConnectionInfo,
    timeout: Duration,
    gate: AsyncMutex<()>,
    rejection: OnceLock<String>,
}

impl ClusterAuth {
    pub(super) fn new(settings: RedisConnectionInfo, timeout: Duration) -> Arc<Self> {
        Arc::new(Self { settings, timeout, gate: AsyncMutex::new(()), rejection: OnceLock::new() })
    }

    pub(super) fn check(&self) -> Result<(), String> {
        match self.rejection.get() {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }

    pub(super) async fn connect_node(
        &self,
        info: ConnectionInfo,
        certificates: Option<&redis::TlsCertificates>,
        options: &AsyncConnectionConfig,
    ) -> Result<MultiplexedConnection, String> {
        let _guard = self.gate.lock().await;
        self.check()?;
        // redis-rs carries an opaque registration ID in its internal connection
        // settings. Rebuild those settings before opening a server connection.
        let settings =
            self.settings.clone().set_db(info.redis_settings().db()).set_protocol(info.redis_settings().protocol());
        let opener = RedisConnectionOpener::new(info.set_redis_settings(settings), certificates, true)?;
        let result = tokio::time::timeout(self.timeout, opener.open(options))
            .await
            .map_err(|_| format!("Redis cluster node connection timed out ({}s)", self.timeout.as_secs()))?;
        if let Err(RedisOpenError::Authentication(error)) = &result {
            let _ = self.rejection.set(error.clone());
        }
        result.map_err(RedisOpenError::into_message)
    }
}

struct ClusterRegistration {
    id: String,
    _owner: watch::Sender<()>,
}

impl Drop for ClusterRegistration {
    fn drop(&mut self) {
        REGISTRATIONS.lock().unwrap().remove(&self.id);
    }
}

#[derive(Clone)]
pub struct ExplicitClusterConnection {
    inner: ClusterConnection<ClusterNodeConnection>,
    auth: Arc<ClusterAuth>,
    _registration: Arc<ClusterRegistration>,
}

impl ExplicitClusterConnection {
    pub(super) async fn open(
        builder: ClusterClientBuilder,
        auth: &Arc<ClusterAuth>,
        deadline: tokio::time::Instant,
        timeout: Duration,
    ) -> Result<Self, String> {
        auth.check()?;
        let (owner, receiver) = watch::channel(());
        let id = format!("dbx-cluster-{}", NEXT_REGISTRATION.fetch_add(1, Ordering::Relaxed));
        REGISTRATIONS.lock().unwrap().insert(id.clone(), (Arc::downgrade(auth), receiver));
        let registration = Arc::new(ClusterRegistration { id, _owner: owner });
        let client = builder
            .username(&registration.id)
            .max_connection_attempts(NonZeroUsize::new(3).unwrap())
            .build()
            .map_err(|error| error.to_string())?;
        let result =
            tokio::time::timeout_at(deadline, client.get_async_generic_connection::<ClusterNodeConnection>()).await;
        auth.check()?;
        let inner = result
            .map_err(|_| format!("Redis cluster connection timed out ({}s)", timeout.as_secs()))?
            .map_err(|error| format!("Redis cluster connection failed: {error}"))?;
        Ok(Self { inner, auth: auth.clone(), _registration: registration })
    }
}

#[derive(Clone)]
struct ClusterNodeConnection {
    inner: MultiplexedConnection,
    database: i64,
}

struct NodeConnectTask(tokio::task::JoinHandle<Result<ClusterNodeConnection, RedisError>>);

impl Drop for NodeConnectTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn cluster_error(message: String) -> RedisError {
    RedisError::from((ErrorKind::Io, "Redis cluster connection failed", message))
}

fn cluster_auth_error(message: String) -> RedisError {
    RedisError::from((ErrorKind::AuthenticationFailed, "Redis authentication rejected", message))
}

impl Connect for ClusterNodeConnection {
    fn connect_with_config<'a, T>(info: T, options: AsyncConnectionConfig) -> RedisFuture<'a, Self>
    where
        T: IntoConnectionInfo + Send + 'a,
    {
        Box::pin(async move {
            let info = info.into_connection_info()?;
            let registration =
                info.redis_settings().username().and_then(|id| REGISTRATIONS.lock().unwrap().get(id).cloned());
            let (auth, mut owner) = registration
                .and_then(|(auth, owner)| auth.upgrade().map(|auth| (auth, owner)))
                .ok_or_else(|| cluster_error("Redis cluster connection has closed".to_owned()))?;
            let database = info.redis_settings().db();
            // redis-rs can suspend a redirected command while refreshing slots.
            // Its suspended connector must still release the shared auth gate.
            let mut task = NodeConnectTask(tokio::spawn(async move {
                tokio::select! {
                    biased;
                    _ = owner.changed() => Err(cluster_error("Redis cluster connection has closed".to_owned())),
                    result = auth.connect_node(info, None, &options) => result
                        .map(|inner| Self { inner, database })
                        .map_err(|error| {
                            // Keep the raw refusal in the scope for the caller.
                            if auth.check().is_err() {
                                RedisError::from((ErrorKind::AuthenticationFailed, "Redis authentication rejected"))
                            } else {
                                cluster_error(error)
                            }
                        }),
                }
            }));
            (&mut task.0).await.map_err(|_| cluster_error("Redis cluster connector stopped".to_owned()))?
        })
    }
}

impl ConnectionLike for ClusterNodeConnection {
    fn req_packed_command<'a>(&'a mut self, cmd: &'a Cmd) -> RedisFuture<'a, Value> {
        self.inner.req_packed_command(cmd)
    }

    fn req_packed_commands<'a>(
        &'a mut self,
        cmd: &'a Pipeline,
        offset: usize,
        count: usize,
    ) -> RedisFuture<'a, Vec<Value>> {
        self.inner.req_packed_commands(cmd, offset, count)
    }

    fn get_db(&self) -> i64 {
        self.database
    }
}

impl ConnectionLike for ExplicitClusterConnection {
    fn req_packed_command<'a>(&'a mut self, cmd: &'a Cmd) -> RedisFuture<'a, Value> {
        Box::pin(async move {
            self.auth.check().map_err(cluster_auth_error)?;
            let result = self.inner.req_packed_command(cmd).await;
            // A different node can reject authentication while this command is
            // in flight. Keep any result the server already acknowledged.
            if result.is_err() {
                self.auth.check().map_err(cluster_auth_error)?;
            }
            result
        })
    }

    fn req_packed_commands<'a>(
        &'a mut self,
        cmd: &'a Pipeline,
        offset: usize,
        count: usize,
    ) -> RedisFuture<'a, Vec<Value>> {
        Box::pin(async move {
            self.auth.check().map_err(cluster_auth_error)?;
            let result = self.inner.req_packed_commands(cmd, offset, count).await;
            if result.is_err() {
                self.auth.check().map_err(cluster_auth_error)?;
            }
            result
        })
    }

    fn get_db(&self) -> i64 {
        self.inner.get_db()
    }
}
