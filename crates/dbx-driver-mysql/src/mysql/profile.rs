//! A profile owns physical capacity across logical pools, including old pool
//! generations still closing. A returned mysql_async connection is recycled
//! asynchronously. Keep the reservation until its one-connection pool drains.
use mysql_async::{Conn, Error, Opts, OptsBuilder, Pool, PoolConstraints};
use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::Instant;

pub const PREWARM_SKIPPED: &str = "MySQL prewarm skipped to preserve the last connection";
pub const OCCUPIED: &str = "MySQL connection limit reached. A query session is holding the connection. Close the session or increase the limit.";
const CLOSED: &str = "MySQL connection pool is closed";

#[derive(Debug, Clone)]
pub struct MySqlProfile(Arc<Inner>);

#[derive(Debug)]
struct Inner {
    state: Mutex<State>,
    changed: Notify,
    pub(crate) creating: tokio::sync::Mutex<()>,
}

#[derive(Debug)]
struct State {
    next_id: u64,
    limit: Option<u32>,
    idle: Duration,
    slots: HashMap<u64, Slot>,
    controls: usize,
    resizing: bool,
    timer: bool,
}

#[derive(Debug)]
struct Slot {
    owner: u64,
    pinned: bool,
    pool: Pool,
    status: Status,
}

#[derive(Debug, Copy, Clone, Eq, PartialEq)]
enum Status {
    Borrowed,
    Idle(Instant),
    Closing,
}

impl State {
    fn next(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn remaining(&self) -> usize {
        self.limit.map_or(usize::MAX, |n| (n as usize).saturating_sub(self.slots.len() + self.controls))
    }

    fn reclaimable(&self) -> Option<u64> {
        self.slots
            .iter()
            .filter_map(|(&id, slot)| match slot.status {
                Status::Idle(since) if !slot.pinned => Some((since, id)),
                _ => None,
            })
            .min()
            .map(|(_, id)| id)
    }
}

// Scope only the construction future. This includes DNS/TLS/setup fallbacks;
// a returned pool carries its owner explicitly for all subsequent checkouts.
tokio::task_local! {
    static BUILD: (MySqlProfile, bool);
    static PREWARM: ();
}

pub async fn prewarm<F: std::future::Future>(future: F) -> F::Output {
    PREWARM.scope((), future).await
}

impl MySqlProfile {
    pub fn new(limit: Option<u32>, idle_secs: u64) -> Self {
        Self(Arc::new(Inner {
            state: Mutex::new(State {
                next_id: 0,
                limit,
                idle: Duration::from_secs(idle_secs),
                slots: HashMap::new(),
                controls: 0,
                resizing: false,
                timer: false,
            }),
            changed: Notify::new(),
            creating: tokio::sync::Mutex::new(()),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub async fn build<F: std::future::Future>(&self, pinned: bool, future: F) -> F::Output {
        BUILD.scope((self.clone(), pinned), future).await
    }

    pub async fn creating(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.0.creating.lock().await
    }

    pub fn current() -> Option<Self> {
        BUILD.try_with(|(profile, _)| profile.clone()).ok()
    }

    pub fn matches(&self, limit: Option<u32>, idle_secs: u64) -> bool {
        let s = self.state();
        !s.resizing && s.limit == limit && s.idle == Duration::from_secs(idle_secs)
    }

    pub(super) fn building_pinned() -> Option<bool> {
        BUILD.try_with(|(_, pinned)| *pinned).ok()
    }

    fn retire(&self, state: &mut State, id: u64) {
        let Some(slot) = state.slots.get_mut(&id) else { return };
        if slot.status == Status::Closing {
            return;
        }
        slot.status = Status::Closing;
        let pool = slot.pool.clone();
        let profile = self.clone();
        // Caller cancellation must not release a slot while disconnect is pending.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = pool.disconnect().await;
                profile.state().slots.remove(&id);
                profile.0.changed.notify_waiters();
            });
        } else {
            state.slots.remove(&id);
        }
    }

    fn arm(&self, state: &mut State) {
        if state.timer || state.idle.is_zero() {
            return;
        }
        state.timer = true;
        let profile = self.clone();
        tokio::spawn(async move {
            loop {
                let changed = profile.0.changed.notified();
                let deadline = {
                    let mut state = profile.state();
                    let mut earliest = None;
                    if !state.idle.is_zero() {
                        let mut expired = Vec::new();
                        for (&id, slot) in &state.slots {
                            if let Status::Idle(since) = slot.status {
                                if slot.pinned {
                                    continue;
                                }
                                let Some(at) = since.checked_add(state.idle) else { continue };
                                if at <= Instant::now() {
                                    expired.push(id);
                                } else {
                                    earliest = Some(at.min(earliest.unwrap_or(at)));
                                }
                            }
                        }
                        for id in expired {
                            profile.retire(&mut state, id);
                        }
                    }
                    let Some(at) = earliest else {
                        state.timer = false;
                        return;
                    };
                    at
                };
                tokio::select! { _ = changed => {}, _ = tokio::time::sleep_until(deadline) => {} }
            }
        });
    }

    /// Validate before any storage writes. Only shrink after checking that
    /// reclaiming *all* safe slots would suffice. Freeze admission until commit.
    pub async fn prepare(&self, limit: Option<u32>, idle_secs: u64) -> Result<ProfileChange, String> {
        let idle = Duration::from_secs(idle_secs);
        let cap = limit.map_or(usize::MAX, |n| n as usize);
        {
            let mut s = self.state();
            if s.resizing {
                return Err("MySQL profile is already being updated".into());
            }
            let needed = s.controls
                + s.slots
                    .values()
                    .filter(|slot| {
                        slot.status == Status::Borrowed || (slot.pinned && matches!(slot.status, Status::Idle(_)))
                    })
                    .count();
            if needed > cap {
                return Err(format!(
                    "MYSQL_SESSIONS_IN_USE:{needed}:{} Free {} of the {needed} occupied MySQL sessions before saving.",
                    needed - cap,
                    needed - cap
                ));
            }
            s.resizing = true;
            let active = s.controls + s.slots.values().filter(|slot| slot.status != Status::Closing).count();
            for _ in cap..active {
                if let Some(id) = s.reclaimable() {
                    self.retire(&mut s, id);
                }
            }
        }
        let change = ProfileChange { profile: self.clone(), limit, idle };
        loop {
            let changed = self.0.changed.notified();
            let within_limit = {
                let s = self.state();
                s.slots.len() + s.controls <= cap
            };
            if within_limit {
                return Ok(change);
            }
            changed.await;
        }
    }

    pub fn reserve_control(&self) -> Result<Reservation, String> {
        let mut s = self.state();
        if s.resizing {
            return Err(OCCUPIED.into());
        }
        let old = if s.remaining() == 0 {
            let id = s.reclaimable().ok_or(OCCUPIED)?;
            Some(s.slots.remove(&id).unwrap().pool)
        } else {
            None
        };
        s.controls += 1;
        let permit = ControlPermit(Some(self.clone()));
        // Transfer the old reservation to the control connection only after
        // disconnect completes, even if the task awaiting it gets cancelled.
        Ok(match old {
            None => Reservation::Ready(permit),
            Some(pool) => Reservation::Draining(tokio::spawn(async move {
                let _ = pool.disconnect().await;
                permit
            })),
        })
    }
}

pub struct ProfileChange {
    profile: MySqlProfile,
    limit: Option<u32>,
    idle: Duration,
}

impl ProfileChange {
    pub fn commit(self) {
        let mut s = self.profile.state();
        s.limit = self.limit;
        s.idle = self.idle;
        self.profile.arm(&mut s);
    }
}

impl Drop for ProfileChange {
    fn drop(&mut self) {
        self.profile.state().resizing = false;
        self.profile.0.changed.notify_waiters();
    }
}

#[derive(Debug)]
pub(super) struct Owner {
    profile: MySqlProfile,
    id: u64,
    pinned: bool,
    closed: std::sync::atomic::AtomicBool,
}

impl Owner {
    fn new(profile: &MySqlProfile, pinned: bool) -> Arc<Self> {
        Arc::new(Self { profile: profile.clone(), id: profile.state().next(), pinned, closed: false.into() })
    }

    pub(super) fn current() -> Option<Arc<Self>> {
        BUILD.try_with(|(profile, pinned)| Self::new(profile, *pinned)).ok()
    }

    pub(super) fn pinned(&self) -> bool {
        self.pinned
    }

    pub(super) fn counts(&self) -> (usize, usize) {
        let s = self.profile.state();
        let owned = s.slots.values().filter(|slot| slot.owner == self.id);
        (owned.clone().count(), owned.filter(|slot| matches!(slot.status, Status::Idle(_))).count())
    }

    pub(super) fn checkout_snapshot(&self, max_connections: usize) -> super::MysqlCheckoutSnapshot {
        let state = self.profile.state();
        let slots = state.slots.values().filter(|slot| slot.owner == self.id);
        let connection_count = slots.clone().count();
        let connections_in_pool = slots.filter(|slot| matches!(slot.status, Status::Idle(_))).count();
        // A profile-wide wait is not a failed network handshake. A checkout
        // timeout here must not evict another user's working connection.
        let available = if state.resizing { 0 } else { state.remaining() };
        super::MysqlCheckoutSnapshot {
            connection_count,
            connections_in_pool,
            max_connections: max_connections.min(connection_count.saturating_add(available)),
        }
    }

    fn close(&self) {
        if self.closed.swap(true, std::sync::atomic::Ordering::AcqRel) {
            return;
        }
        let mut s = self.profile.state();
        let owned: Vec<_> = s.slots.iter().filter_map(|(&id, slot)| (slot.owner == self.id).then_some(id)).collect();
        for id in owned {
            self.profile.retire(&mut s, id);
        }
        self.profile.0.changed.notify_waiters();
    }

    pub(super) async fn disconnect(&self) {
        self.close();
        loop {
            let changed = self.profile.0.changed.notified();
            if self.counts().0 == 0 {
                return;
            }
            changed.await;
        }
    }

    fn try_borrow(&self, opts: &Opts, max: usize) -> Result<Option<(u64, Pool)>, &'static str> {
        let mut s = self.profile.state();
        if self.closed.load(std::sync::atomic::Ordering::Acquire) {
            return Err(CLOSED);
        }
        let prewarm = PREWARM.try_with(|_| ()).is_ok();
        let mut count = 0;
        for (&id, slot) in &mut s.slots {
            if slot.owner != self.id {
                continue;
            }
            count += 1;
            if matches!(slot.status, Status::Idle(_)) {
                slot.status = Status::Borrowed;
                return Ok(Some((id, slot.pool.clone())));
            }
        }
        if prewarm && (s.resizing || s.remaining() <= 1) {
            return Err(PREWARM_SKIPPED);
        }
        if s.resizing || count >= max || (self.pinned && count > 0) {
            return Ok(None);
        }
        if s.remaining() == 0 {
            // A pending close already makes room for a waiter. Recheck after
            // it drains instead of evicting another slot on every wakeup.
            if s.slots.values().any(|slot| slot.status == Status::Closing) {
                return Ok(None);
            }
            if let Some(id) = s.reclaimable() {
                self.profile.retire(&mut s, id);
            } else if s.controls == 0 && s.slots.values().all(|slot| slot.pinned && slot.status != Status::Closing) {
                return Err(OCCUPIED);
            }
            return Ok(None);
        }
        let id = s.next();
        // One underlying pool per reserved slot. The driver's idle TTL of
        // zero keeps precisely min idle connections. DBX owns idle eviction.
        let pool_opts = opts
            .pool_opts()
            .clone()
            .with_constraints(PoolConstraints::new(1, 1).unwrap())
            .with_inactive_connection_ttl(Duration::ZERO);
        let pool = Pool::new(OptsBuilder::from_opts(opts.clone()).pool_opts(pool_opts));
        s.slots.insert(id, Slot { owner: self.id, pinned: self.pinned, pool: pool.clone(), status: Status::Borrowed });
        Ok(Some((id, pool)))
    }

    pub(super) async fn borrow(self: &Arc<Self>, opts: &Opts, max: usize) -> Result<MySqlConn, Error> {
        loop {
            let changed = self.profile.0.changed.notified();
            let Some((id, pool)) = self.try_borrow(opts, max).map_err(|msg| Error::Other(msg.into()))? else {
                changed.await;
                continue;
            };
            let mut lease = Lease { owner: self.clone(), id, discard: true };
            let inner = pool.get_conn().await?;
            // Proxies which cannot reset cannot safely share an old session.
            lease.discard = !self.pinned && !opts.pool_opts().reset_connection();
            return Ok(MySqlConn { inner, lease: Some(lease) });
        }
    }
}

impl Drop for Owner {
    fn drop(&mut self) {
        self.close();
    }
}

impl super::MySqlPool {
    /// A compressed or LOCAL INFILE session is an optional optimization. Keep
    /// a slot available for ordinary reads and writes during the transfer.
    /// The lease is the sole owner, so its pool drains when the session ends.
    pub async fn get_transfer_conn(&self, opts: OptsBuilder) -> Result<MySqlConn, Error> {
        let Some(owner) = &self.owner else {
            return Conn::new(opts).await.map(Into::into);
        };
        let dedicated = Owner::new(&owner.profile, true);
        prewarm(dedicated.borrow(&Opts::from(opts), 1)).await
    }
}

#[derive(Debug)]
struct Lease {
    owner: Arc<Owner>,
    id: u64,
    discard: bool,
}

impl Lease {
    // A manual transaction can hold a shared checkout between statements.
    // Treat it like a tab until the caller returns the physical connection.
    fn pin_for_transaction(&self) {
        let profile = &self.owner.profile;
        if let Some(slot) = profile.state().slots.get_mut(&self.id) {
            slot.pinned = true;
        }
        profile.0.changed.notify_waiters();
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let profile = &self.owner.profile;
        let mut s = profile.state();
        if self.discard {
            profile.retire(&mut s, self.id);
        } else if let Some(slot) = s.slots.get_mut(&self.id) {
            if slot.status == Status::Borrowed {
                slot.status = Status::Idle(Instant::now());
                slot.pinned = self.owner.pinned;
                if !slot.pinned {
                    profile.arm(&mut s);
                }
            }
        }
        profile.0.changed.notify_waiters();
    }
}

/// Drop the driver connection before exposing the slot for another checkout.
#[derive(Debug)]
pub struct MySqlConn {
    inner: Conn,
    lease: Option<Lease>,
}

impl From<Conn> for MySqlConn {
    fn from(inner: Conn) -> Self {
        Self { inner, lease: None }
    }
}

impl Deref for MySqlConn {
    type Target = Conn;
    fn deref(&self) -> &Conn {
        &self.inner
    }
}
impl DerefMut for MySqlConn {
    fn deref_mut(&mut self) -> &mut Conn {
        &mut self.inner
    }
}

impl MySqlConn {
    pub fn pin_for_transaction(&mut self) {
        if let Some(lease) = &self.lease {
            lease.pin_for_transaction();
        }
    }

    /// Select a database for an unqualified metadata probe. RESET cannot restore
    /// an absent default database, so retire a shared lease even if USE is interrupted.
    pub async fn select_metadata_database(&mut self, database: &str) -> Result<(), String> {
        if let Some(lease) = &mut self.lease {
            if !lease.owner.pinned {
                lease.discard = true;
            }
        }
        super::select_session_database(self, database).await
    }

    pub async fn disconnect(mut self) -> Result<(), Error> {
        if let Some(lease) = &mut self.lease {
            lease.discard = true;
        }
        self.inner.disconnect().await
    }

    pub fn control(&self) -> MySqlControl {
        MySqlControl { opts: self.opts().clone(), profile: self.lease.as_ref().map(|l| l.owner.profile.clone()) }
    }
}

#[derive(Clone)]
pub struct MySqlControl {
    opts: Opts,
    profile: Option<MySqlProfile>,
}

pub struct ControlPermit(Option<MySqlProfile>);
impl Drop for ControlPermit {
    fn drop(&mut self) {
        if let Some(profile) = &self.0 {
            profile.state().controls -= 1;
            profile.0.changed.notify_waiters();
        }
    }
}

pub enum Reservation {
    Ready(ControlPermit),
    Draining(tokio::task::JoinHandle<ControlPermit>),
}
impl Reservation {
    pub async fn ready(self) -> Result<ControlPermit, String> {
        match self {
            Self::Ready(permit) => Ok(permit),
            Self::Draining(task) => task.await.map_err(|e| e.to_string()),
        }
    }
}

impl MySqlControl {
    pub fn reserve(&self) -> Result<Reservation, String> {
        self.profile.as_ref().map_or_else(|| Ok(Reservation::Ready(ControlPermit(None))), MySqlProfile::reserve_control)
    }

    pub async fn kill(&self, id: u32, timeout: Duration) -> Result<(), String> {
        self.kill_reserved(self.reserve()?, id, timeout).await
    }

    pub async fn kill_reserved(&self, reservation: Reservation, id: u32, timeout: Duration) -> Result<(), String> {
        let _permit = reservation.ready().await?;
        super::kill_query_with_opts(self.opts.clone(), id, timeout).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mysql::{self, MySqlPool};
    use mysql_async::prelude::Queryable;
    use tokio::time::timeout;

    async fn handle(profile: &MySqlProfile, pinned: bool) -> Arc<Owner> {
        profile.build(pinned, async { Owner::current().unwrap() }).await
    }

    #[tokio::test]
    async fn idle_manual_transaction_reports_busy_until_its_owner_releases_it() {
        let profile = MySqlProfile::new(Some(1), 0);
        let shared = handle(&profile, false).await;
        let opts = Opts::default();
        let (id, _) = shared.try_borrow(&opts, 10).unwrap().unwrap();
        let lease = Lease { owner: shared.clone(), id, discard: false };
        assert!(shared.try_borrow(&opts, 10).unwrap().is_none());
        lease.pin_for_transaction();
        assert_eq!(shared.try_borrow(&opts, 10).unwrap_err(), OCCUPIED);
        assert!(profile.reserve_control().is_err());
        drop(lease);
        assert_eq!(shared.try_borrow(&opts, 10).unwrap().unwrap().0, id);
    }

    #[tokio::test]
    async fn prewarm_and_control_reserve_capacity_across_owners() {
        let profile = MySqlProfile::new(Some(3), 0);
        let (a, b, c) = (handle(&profile, true).await, handle(&profile, true).await, handle(&profile, true).await);
        let opts = Opts::default();
        for owner in [&a, &b] {
            assert!(prewarm(async { owner.try_borrow(&opts, 1) }).await.unwrap().is_some());
        }
        assert_eq!(prewarm(async { c.try_borrow(&opts, 1) }).await.unwrap_err(), PREWARM_SKIPPED);
        let control = profile.reserve_control().unwrap();
        assert!(profile.reserve_control().is_err());
        drop(control);
        assert!(c.try_borrow(&opts, 1).unwrap().is_some());
        let shared = handle(&profile, false).await;
        assert_eq!(shared.try_borrow(&opts, 10).unwrap_err(), OCCUPIED);
    }

    #[tokio::test]
    async fn shrinking_is_transactional_and_does_not_discard_pinned_sessions() {
        let profile = MySqlProfile::new(Some(3), 0);
        let (a, b, c) = (handle(&profile, true).await, handle(&profile, true).await, handle(&profile, false).await);
        let opts = Opts::default();
        for owner in [&a, &b, &c] {
            let (id, _) = owner.try_borrow(&opts, 1).unwrap().unwrap();
            drop(Lease { owner: owner.clone(), id, discard: false });
        }
        assert!(profile.prepare(Some(1), 60).await.err().unwrap().contains("MYSQL_SESSIONS_IN_USE:2:1"));
        assert!(profile.matches(Some(3), 0));
        assert_eq!(c.counts(), (1, 1));
        let pending = profile.prepare(Some(2), 60).await.unwrap();
        assert!(profile.reserve_control().is_err());
        drop(pending);
        assert!(profile.matches(Some(3), 0));
        assert_eq!(a.counts(), (1, 1));
        assert_eq!(b.counts(), (1, 1));
        profile.prepare(Some(2), 60).await.unwrap().commit();
        assert!(profile.matches(Some(2), 60));
        assert_eq!(c.counts(), (0, 0));
    }

    #[tokio::test]
    async fn optional_transfer_counts_its_handshake_and_leaves_the_last_slot_free() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let opts = OptsBuilder::default().ip_or_hostname("127.0.0.1").tcp_port(listener.local_addr().unwrap().port());
        let profile = MySqlProfile::new(Some(2), 0);
        let pool = profile.build(false, async { MySqlPool::new(opts.clone(), 10) }).await;
        let transfer = tokio::spawn({
            let pool = pool.clone();
            let opts = opts.clone();
            async move { pool.get_transfer_conn(opts).await }
        });
        let _first = timeout(Duration::from_secs(2), listener.accept()).await.unwrap().unwrap();
        assert_eq!(profile.state().remaining(), 1);
        let error = timeout(Duration::from_secs(1), pool.get_transfer_conn(opts)).await.unwrap().unwrap_err();
        assert!(error.to_string().contains(PREWARM_SKIPPED));
        let regular = tokio::spawn(async move { pool.get_conn().await });
        let _second = timeout(Duration::from_secs(2), listener.accept()).await.unwrap().unwrap();
        assert_eq!(profile.state().remaining(), 0);
        assert!(timeout(Duration::from_millis(80), listener.accept()).await.is_err());
        transfer.abort();
        regular.abort();
        let _ = tokio::join!(transfer, regular);
        timeout(Duration::from_secs(2), async {
            while !profile.state().slots.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn no_second_handshake_during_checkout_or_cancellation() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let opts = OptsBuilder::default().ip_or_hostname("127.0.0.1").tcp_port(listener.local_addr().unwrap().port());
        let profile = MySqlProfile::new(Some(1), 60);
        let a = profile.build(false, async { MySqlPool::new(opts.clone(), 10) }).await;
        let b = profile.build(false, async { MySqlPool::new(opts, 10) }).await;
        let pending = tokio::spawn(async move { a.get_conn().await });
        let (mut socket, _) = timeout(Duration::from_secs(2), listener.accept()).await.unwrap().unwrap();
        let competing = tokio::spawn(async move { b.get_conn().await });
        assert!(timeout(Duration::from_millis(80), listener.accept()).await.is_err());
        assert!(profile.reserve_control().is_err());
        pending.abort();
        let _ = pending.await;
        use tokio::io::AsyncReadExt;
        assert_eq!(timeout(Duration::from_secs(2), socket.read(&mut [0; 1])).await.unwrap().unwrap(), 0);
        let _second = timeout(Duration::from_secs(2), listener.accept()).await.unwrap().unwrap();
        competing.abort();
        let _ = competing.await;
    }

    #[tokio::test]
    async fn profile_limits_concurrent_handshakes_and_classifies_waiters() {
        for limit in [1u32, 3] {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let opts =
                OptsBuilder::default().ip_or_hostname("127.0.0.1").tcp_port(listener.local_addr().unwrap().port());
            let profile = MySqlProfile::new(Some(limit), 0);
            let mut tasks = tokio::task::JoinSet::new();
            for _ in 0..20 {
                let pool = profile.build(false, async { MySqlPool::new(opts.clone(), 10) }).await;
                tasks.spawn(async move { pool.get_conn().await });
            }
            let mut sockets = Vec::new();
            for _ in 0..limit {
                sockets.push(timeout(Duration::from_secs(2), listener.accept()).await.unwrap().unwrap());
            }
            let other = profile.build(false, async { MySqlPool::new(opts.clone(), 10) }).await;
            assert_eq!(
                mysql::classify_mysql_checkout_stage(mysql::mysql_checkout_snapshot(&other, 10)),
                mysql::MysqlCheckoutStage::Wait
            );
            assert!(timeout(Duration::from_millis(100), listener.accept()).await.is_err());
            assert_eq!(profile.state().slots.len(), limit as usize);
            assert!(profile.reserve_control().is_err());
            tasks.shutdown().await;
            timeout(Duration::from_secs(2), async {
                while !profile.state().slots.is_empty() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(profile.reserve_control().is_ok());
        }
    }

    #[tokio::test]
    async fn changing_idle_deadline_rechecks_last_return_and_zero_disables_it() {
        for secs in [1, 29, 30, 60] {
            let profile = MySqlProfile::new(Some(1), secs);
            let owner = handle(&profile, false).await;
            let opts = Opts::default();
            let (id, _) = owner.try_borrow(&opts, 1).unwrap().unwrap();
            drop(Lease { owner: owner.clone(), id, discard: false });
            profile.prepare(Some(1), 0).await.unwrap().commit();
            // Move last use into the past without changing the runtime clock.
            profile.state().slots.get_mut(&id).unwrap().status =
                Status::Idle(Instant::now() - Duration::from_secs(360));
            tokio::task::yield_now().await;
            assert_eq!(owner.try_borrow(&opts, 1).unwrap().unwrap().0, id);
            drop(Lease { owner: owner.clone(), id, discard: false });
            profile.state().slots.get_mut(&id).unwrap().status =
                Status::Idle(Instant::now() - Duration::from_secs(secs - 1));
            profile.prepare(Some(1), secs).await.unwrap().commit();
            tokio::task::yield_now().await;
            assert_eq!(owner.counts(), (1, 1));
            profile.state().slots.get_mut(&id).unwrap().status =
                Status::Idle(Instant::now() - Duration::from_secs(secs));
            profile.0.changed.notify_waiters();
            timeout(Duration::from_secs(1), async {
                while owner.counts().0 != 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn idle_zero_keeps_all_slots_and_positive_timeout_reclaims_only_idle_shared() {
        let profile = MySqlProfile::new(Some(3), 0);
        let shared = handle(&profile, false).await;
        let tab = handle(&profile, true).await;
        let opts = Opts::default();
        let mut ids = Vec::new();
        for owner in [&shared, &shared, &tab] {
            ids.push(owner.try_borrow(&opts, 10).unwrap().unwrap().0);
        }
        let past = Instant::now() - Duration::from_secs(360);
        for slot in profile.state().slots.values_mut() {
            slot.status = Status::Idle(past);
        }
        assert_eq!(shared.counts(), (2, 2));
        let active = shared.try_borrow(&opts, 10).unwrap().unwrap().0;
        profile.prepare(Some(3), 1).await.unwrap().commit();
        timeout(Duration::from_secs(1), async {
            while shared.counts().0 > 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(ids.contains(&active));
        assert_eq!(shared.counts(), (1, 0));
        assert_eq!(tab.counts(), (1, 1));
    }

    #[tokio::test]
    #[ignore = "requires an isolated MySQL server with DBX_REVIEW_MYSQL_URL and DBX_REVIEW_MYSQL_DATABASE"]
    async fn mysql_profile_live_reuse_and_isolation() {
        let url = std::env::var("DBX_REVIEW_MYSQL_URL").unwrap();
        let database = std::env::var("DBX_REVIEW_MYSQL_DATABASE").unwrap();
        let profile = MySqlProfile::new(Some(1), 0);
        let connect = |pinned| {
            profile.build(pinned, mysql::connect_with_ca_cert_and_pool_limit(&url, None, Duration::from_secs(3), 1))
        };
        let shared = connect(false).await.unwrap();
        let id = {
            let mut conn = shared.get_conn().await.unwrap();
            conn.query_drop("SET @dbx_profile_test = 1").await.unwrap();
            conn.query_drop(format!(
                "CREATE TEMPORARY TABLE {}.dbx_profile_temp(id INT)",
                mysql::quote_identifier(&database)
            ))
            .await
            .unwrap();
            conn.id()
        };
        let rows = mysql::list_tables_filtered(&shared, &database, Some("dbx_no_match_16137"), None, None, None, None)
            .await
            .unwrap();
        assert!(rows.is_empty());
        {
            let mut conn = shared.get_conn().await.unwrap();
            assert_eq!(conn.id(), id);
            assert!(conn
                .query_drop(format!("SELECT * FROM {}.dbx_profile_temp", mysql::quote_identifier(&database)))
                .await
                .is_err());
            assert_eq!(conn.query_first::<u32, _>("SELECT @dbx_profile_test IS NULL").await.unwrap(), Some(1));
        }
        assert!(prewarm(connect(true)).await.unwrap_err().contains(PREWARM_SKIPPED));
        let tab = connect(true).await.unwrap();
        let mut conn = tab.get_conn().await.unwrap();
        assert_ne!(conn.id(), id);
        let tab_id = conn.id();
        conn.query_drop("SET @dbx_profile_test = 42").await.unwrap();
        conn.query_drop("START TRANSACTION").await.unwrap();
        drop(conn);
        assert!(shared.get_conn().await.unwrap_err().to_string().contains(OCCUPIED));
        let mut conn = tab.get_conn().await.unwrap();
        assert_eq!(conn.id(), tab_id);
        assert!(mysql::ping_session_status_on_conn(&mut conn).await.unwrap().in_transaction);
        conn.query_drop("ROLLBACK").await.unwrap();
        assert_eq!(conn.query_first::<u32, _>("SELECT @dbx_profile_test").await.unwrap(), Some(42));
        drop(conn);
        tab.disconnect().await.unwrap();
        profile.prepare(Some(1), 1).await.unwrap().commit();
        drop(shared.get_conn().await.unwrap());
        tokio::time::sleep(Duration::from_millis(1250)).await;
        assert_eq!(shared.idle_connections(), 0);
        shared.disconnect().await.unwrap();
    }

    /// Each database case01..case20 contains marker_NN and a table
    /// named shared_name with column c_NN and index idx_NN.
    #[tokio::test]
    #[ignore = "requires isolated case01..case20 fixtures and DBX_REVIEW_MYSQL_OBSERVER_URL"]
    async fn mysql_profile_live_many_databases() {
        let observer = std::env::var("DBX_REVIEW_MYSQL_OBSERVER_URL").unwrap();
        let mut observer = Conn::new(Opts::from_url(&observer).unwrap()).await.unwrap();
        let base = std::env::var("DBX_REVIEW_MYSQL_URL").unwrap();
        let user = Opts::from_url(&base).unwrap().user().unwrap().to_string();
        let threads = format!(
            "SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_USER={}",
            mysql::quote_value(&user)
        );
        for limit in [None, Some(1), Some(3)] {
            let profile = MySqlProfile::new(limit, 0);
            let shared = profile
                .build(false, mysql::connect_with_ca_cert_and_pool_limit(&base, None, Duration::from_secs(4), 10))
                .await
                .unwrap();
            let read = |i: usize| {
                let pool = &shared;
                async move {
                    let db = format!("case{i:02}");
                    let tables = mysql::list_tables_filtered(pool, &db, None, None, None, None, None).await.unwrap();
                    assert!(tables.iter().any(|table| table.name == format!("marker_{i:02}")));
                    let columns = mysql::get_columns(pool, &db, "shared_name").await.unwrap();
                    assert_eq!(columns[0].name, format!("c_{i:02}"));
                    let indexes = mysql::list_indexes(pool, &db, "shared_name").await.unwrap();
                    assert!(indexes.iter().any(|index| index.name == format!("idx_{i:02}")));
                }
            };
            for i in 1..=20 {
                read(i).await;
            }
            let count = observer.query_first::<u32, _>(&threads).await.unwrap().unwrap();
            assert_eq!(count, 1);
            if let Some(cap) = limit {
                futures::future::join_all((1..=20).map(read)).await;
                let count = observer.query_first::<u32, _>(&threads).await.unwrap().unwrap();
                assert_eq!(count, cap);
                assert_eq!(shared.idle_connections(), cap as usize);
                println!("cap={cap}, 20 concurrent metadata reads, idle={count}");
                profile.prepare(Some(1), 0).await.unwrap().commit();
                assert_eq!(shared.idle_connections(), 1);
            } else {
                println!("default, 20 sequential metadata reads, idle={count}");
            }
            shared.disconnect().await.unwrap();
        }
        observer.disconnect().await.unwrap();
    }
}
