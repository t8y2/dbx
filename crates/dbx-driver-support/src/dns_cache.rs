use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::net::{lookup_host, TcpStream};
use tokio::sync::watch;
use tokio::time::Instant;

/// Default lifetime of a cached host resolution.
///
/// Long enough to cover initial connection, browsing databases, opening tables,
/// and spawning tab/query pools without re-triggering macOS `mDNSResponder`'s
/// ~5 s `.local` unicast fallback timeout, yet short enough for DNS changes to
/// refresh naturally even without a connect failure.
pub const DEFAULT_DNS_CACHE_TTL: Duration = Duration::from_secs(120);

/// Maximum number of distinct hostnames kept in the process-wide DNS cache.
pub const DEFAULT_DNS_CACHE_CAPACITY: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHost {
    pub ips: Vec<IpAddr>,
    pub from_cache: bool,
}

#[derive(Debug)]
pub enum TcpConnectError {
    Timeout,
    Io(io::Error),
}

impl fmt::Display for TcpConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout => f.write_str("connection timed out"),
            Self::Io(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for TcpConnectError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Timeout => None,
            Self::Io(err) => Some(err),
        }
    }
}

type SharedLookupResult = Result<Vec<IpAddr>, (io::ErrorKind, String)>;

#[derive(Clone)]
struct CacheEntry {
    ips: Vec<IpAddr>,
    expires_at: Instant,
    last_used_at: Instant,
}

struct InFlightLookup {
    receiver: watch::Receiver<Option<SharedLookupResult>>,
    lookup_id: u64,
}

#[derive(Default)]
struct CacheState {
    entries: HashMap<String, CacheEntry>,
    in_flight: HashMap<String, InFlightLookup>,
    next_lookup_id: u64,
}

impl CacheState {
    fn insert_entry(&mut self, key: String, ips: Vec<IpAddr>, ttl: Duration, max_entries: usize, now: Instant) {
        if max_entries == 0 || ttl.is_zero() || ips.is_empty() {
            return;
        }
        self.entries.retain(|_, entry| entry.expires_at > now);
        if !self.entries.contains_key(&key) && self.entries.len() >= max_entries {
            if let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| (entry.last_used_at, entry.expires_at))
                .map(|(candidate, _)| candidate.clone())
            {
                self.entries.remove(&evict_key);
            }
        }
        self.entries.insert(key, CacheEntry { ips, expires_at: now + ttl, last_used_at: now });
    }
}

struct InFlightCleanupGuard {
    state: Arc<Mutex<CacheState>>,
    key: String,
    lookup_id: u64,
    armed: bool,
}

impl Drop for InFlightCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.in_flight.get(&self.key).is_some_and(|flight| flight.lookup_id == self.lookup_id) {
            state.in_flight.remove(&self.key);
        }
    }
}

/// Bounded, TTL-based, single-flight application DNS cache.
///
/// Keyed by normalized hostname (case-insensitive) and storing deduplicated IP
/// addresses in resolver order. Callers must preserve the original hostname for
/// TLS SNI and certificate hostname verification whenever dialing cached IPs.
#[derive(Clone)]
pub struct DnsCache {
    ttl: Duration,
    max_entries: usize,
    state: Arc<Mutex<CacheState>>,
}

impl DnsCache {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self { ttl, max_entries, state: Arc::new(Mutex::new(CacheState::default())) }
    }

    pub async fn resolve_ips(&self, host: &str, port: u16) -> io::Result<ResolvedHost> {
        self.resolve_ips_with(host, port, system_lookup_ips).await
    }

    /// Resolves `host` using the cache and single-flight deduplication, calling
    /// `lookup` only on a cache miss when no lookup for `host` is in flight.
    ///
    /// The underlying lookup runs in a spawned Tokio task so cancelling or
    /// timing out one waiter cannot cancel another waiter sharing the lookup.
    pub async fn resolve_ips_with<F, Fut>(&self, host: &str, port: u16, lookup: F) -> io::Result<ResolvedHost>
    where
        F: FnOnce(String, u16) -> Fut + Send + 'static,
        Fut: Future<Output = io::Result<Vec<IpAddr>>> + Send + 'static,
    {
        let trimmed = host.trim();
        if trimmed.is_empty() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "DNS lookup host cannot be empty"));
        }
        if let Some(ip) = parse_ip_literal(trimmed) {
            return Ok(ResolvedHost { ips: vec![ip], from_cache: false });
        }

        let key = trimmed.to_ascii_lowercase();
        let now = Instant::now();
        let mut receiver = {
            let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = state.entries.get_mut(&key) {
                if entry.expires_at > now {
                    entry.last_used_at = now;
                    return Ok(ResolvedHost { ips: entry.ips.clone(), from_cache: true });
                }
                state.entries.remove(&key);
            }

            if let Some(existing) = state.in_flight.get(&key) {
                existing.receiver.clone()
            } else {
                state.next_lookup_id = state.next_lookup_id.wrapping_add(1);
                let lookup_id = state.next_lookup_id;
                let (tx, rx) = watch::channel(None);
                state.in_flight.insert(key.clone(), InFlightLookup { receiver: rx.clone(), lookup_id });

                let shared_state = Arc::clone(&self.state);
                let task_key = key.clone();
                let lookup_host_arg = trimmed.to_string();
                let ttl = self.ttl;
                let max_entries = self.max_entries;

                tokio::spawn(async move {
                    let mut guard = InFlightCleanupGuard {
                        state: Arc::clone(&shared_state),
                        key: task_key.clone(),
                        lookup_id,
                        armed: true,
                    };

                    let resolved: SharedLookupResult = match lookup(lookup_host_arg.clone(), port).await {
                        Ok(ips) => {
                            let deduped = dedup_ips_preserving_order(ips);
                            if deduped.is_empty() {
                                Err((
                                    io::ErrorKind::AddrNotAvailable,
                                    format!("DNS resolution returned no addresses for `{lookup_host_arg}`"),
                                ))
                            } else {
                                Ok(deduped)
                            }
                        }
                        Err(err) => Err((err.kind(), err.to_string())),
                    };

                    {
                        let mut state = shared_state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        let still_current =
                            state.in_flight.get(&task_key).is_some_and(|flight| flight.lookup_id == lookup_id);
                        if still_current {
                            state.in_flight.remove(&task_key);
                            if let Ok(ref ips) = resolved {
                                state.insert_entry(task_key, ips.clone(), ttl, max_entries, Instant::now());
                            }
                        }
                        guard.armed = false;
                    }

                    let _ = tx.send(Some(resolved));
                });

                rx
            }
        };

        loop {
            if let Some(result) = receiver.borrow().clone() {
                return match result {
                    Ok(ips) => Ok(ResolvedHost { ips, from_cache: false }),
                    Err((kind, msg)) => Err(io::Error::new(kind, msg)),
                };
            }
            if receiver.changed().await.is_err() {
                return Err(io::Error::other(format!("DNS lookup task for `{trimmed}` aborted")));
            }
        }
    }

    /// Unconditionally evicts any cached entry and detaches any in-flight lookup
    /// for `host` so stale results cannot repopulate the cache.
    pub fn invalidate(&self, host: &str) {
        let Some(key) = normalize_cache_key(host) else {
            return;
        };
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.entries.remove(&key);
        state.in_flight.remove(&key);
    }

    /// Evicts the cached entry for `host` only if it still matches `ips`.
    ///
    /// Prevents a slow failure on an older IP list from clobbering a fresher
    /// resolution already written by another concurrent task.
    pub fn invalidate_if_matches(&self, host: &str, ips: &[IpAddr]) {
        let Some(key) = normalize_cache_key(host) else {
            return;
        };
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.entries.get(&key).is_some_and(|entry| entry.ips.as_slice() == ips) {
            state.entries.remove(&key);
        }
    }

    /// Dials a TCP stream to `(host, port)` using cached DNS resolution.
    ///
    /// If dialing a cached address fails, the stale cache entry is invalidated
    /// and a fresh lookup is attempted within the remaining `timeout` budget.
    /// When the fresh lookup yields different IPs, the dial is retried once.
    pub async fn connect_tcp(&self, host: &str, port: u16, timeout: Duration) -> Result<TcpStream, TcpConnectError> {
        self.connect_tcp_with(host, port, timeout, system_lookup_ips).await
    }

    pub async fn connect_tcp_with<F, Fut>(
        &self,
        host: &str,
        port: u16,
        timeout: Duration,
        lookup: F,
    ) -> Result<TcpStream, TcpConnectError>
    where
        F: Fn(String, u16) -> Fut + Clone + Send + 'static,
        Fut: Future<Output = io::Result<Vec<IpAddr>>> + Send + 'static,
    {
        let deadline = Instant::now() + timeout;
        let resolved = match tokio::time::timeout(timeout, self.resolve_ips_with(host, port, lookup.clone())).await {
            Ok(Ok(resolved)) => resolved,
            Ok(Err(err)) => return Err(TcpConnectError::Io(err)),
            Err(_) => return Err(TcpConnectError::Timeout),
        };

        let first_err = match dial_resolved_ips(&resolved.ips, port, deadline).await {
            Ok(stream) => return Ok(stream),
            Err(err) => err,
        };

        self.invalidate_if_matches(host, &resolved.ips);
        if !resolved.from_cache {
            return Err(first_err);
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(first_err);
        }

        let fresh = match tokio::time::timeout(remaining, self.resolve_ips_with(host, port, lookup)).await {
            Ok(Ok(fresh)) => fresh,
            Ok(Err(_)) | Err(_) => return Err(first_err),
        };

        if fresh.ips == resolved.ips {
            self.invalidate_if_matches(host, &fresh.ips);
            return Err(first_err);
        }

        match dial_resolved_ips(&fresh.ips, port, deadline).await {
            Ok(stream) => Ok(stream),
            Err(retry_err) => {
                self.invalidate_if_matches(host, &fresh.ips);
                Err(retry_err)
            }
        }
    }

    #[cfg(test)]
    fn cached_len(&self) -> usize {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entries.len()
    }
}

async fn dial_resolved_ips(ips: &[IpAddr], port: u16, deadline: Instant) -> Result<TcpStream, TcpConnectError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(TcpConnectError::Timeout);
    }
    let addrs: Vec<SocketAddr> = ips.iter().map(|ip| SocketAddr::new(*ip, port)).collect();
    match tokio::time::timeout(remaining, TcpStream::connect(&*addrs)).await {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(err)) => Err(TcpConnectError::Io(err)),
        Err(_) => Err(TcpConnectError::Timeout),
    }
}

async fn system_lookup_ips(host: String, port: u16) -> io::Result<Vec<IpAddr>> {
    let resolved = lookup_host((host.as_str(), port)).await?;
    Ok(resolved.map(|addr| addr.ip()).collect())
}

fn dedup_ips_preserving_order(ips: Vec<IpAddr>) -> Vec<IpAddr> {
    let mut deduped = Vec::with_capacity(ips.len());
    for ip in ips {
        if !deduped.contains(&ip) {
            deduped.push(ip);
        }
    }
    deduped
}

fn normalize_cache_key(host: &str) -> Option<String> {
    let trimmed = host.trim();
    if trimmed.is_empty() || parse_ip_literal(trimmed).is_some() {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

/// Strips surrounding brackets from an IPv6 literal such as `[2001:db8::1]`.
pub fn strip_ipv6_brackets(host: &str) -> &str {
    if let Some(inner) = host.strip_prefix('[').and_then(|value| value.strip_suffix(']')) {
        if inner.parse::<Ipv6Addr>().is_ok() {
            return inner;
        }
    }
    host
}

/// Parses `host` as an IPv4 or IPv6 literal (with or without IPv6 brackets).
pub fn parse_ip_literal(host: &str) -> Option<IpAddr> {
    let trimmed = host.trim();
    strip_ipv6_brackets(trimmed).parse::<IpAddr>().ok()
}

pub fn global_dns_cache() -> &'static DnsCache {
    static GLOBAL_DNS_CACHE: OnceLock<DnsCache> = OnceLock::new();
    GLOBAL_DNS_CACHE.get_or_init(|| DnsCache::new(DEFAULT_DNS_CACHE_TTL, DEFAULT_DNS_CACHE_CAPACITY))
}

pub async fn resolve_host_ips(host: &str, port: u16) -> io::Result<ResolvedHost> {
    global_dns_cache().resolve_ips(host, port).await
}

pub fn invalidate_host(host: &str) {
    global_dns_cache().invalidate(host);
}

pub fn invalidate_host_if_matches(host: &str, ips: &[IpAddr]) {
    global_dns_cache().invalidate_if_matches(host, ips);
}

pub async fn connect_tcp_cached(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, TcpConnectError> {
    global_dns_cache().connect_tcp(host, port, timeout).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;
    use tokio::sync::Notify;

    #[test]
    fn parse_ip_literal_handles_v4_v6_and_bracketed_v6() {
        assert_eq!(parse_ip_literal("127.0.0.1"), Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert_eq!(parse_ip_literal("::1"), Some(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert_eq!(parse_ip_literal("[2001:db8::1]"), Some("2001:db8::1".parse().unwrap()));
        assert_eq!(parse_ip_literal("mysql.corp.local"), None);
        assert_eq!(parse_ip_literal("[not-an-ip]"), None);
    }

    #[tokio::test]
    async fn cache_hit_and_case_insensitive_normalization() {
        let cache = DnsCache::new(Duration::from_secs(60), 16);
        let calls = Arc::new(AtomicUsize::new(0));
        let ip = IpAddr::V4(Ipv4Addr::new(10, 1, 2, 3));

        let lookup = {
            let calls = Arc::clone(&calls);
            move |_host: String, _port: u16| {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![ip, ip])
                }
            }
        };

        let first = cache.resolve_ips_with("MySQL.Corp.Local", 3306, lookup.clone()).await.unwrap();
        assert_eq!(first, ResolvedHost { ips: vec![ip], from_cache: false });

        let second = cache.resolve_ips_with("mysql.corp.local", 3306, lookup).await.unwrap();
        assert_eq!(second, ResolvedHost { ips: vec![ip], from_cache: true });
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn ip_literals_bypass_cache_and_resolver() {
        let cache = DnsCache::new(Duration::from_secs(60), 16);
        let calls = Arc::new(AtomicUsize::new(0));
        let lookup = {
            let calls = Arc::clone(&calls);
            move |_host: String, _port: u16| {
                let calls = Arc::clone(&calls);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 9))])
                }
            }
        };

        let v4 = cache.resolve_ips_with("127.0.0.1", 3306, lookup.clone()).await.unwrap();
        let v6 = cache.resolve_ips_with("[::1]", 3306, lookup).await.unwrap();
        assert_eq!(v4, ResolvedHost { ips: vec![IpAddr::V4(Ipv4Addr::LOCALHOST)], from_cache: false });
        assert_eq!(v6, ResolvedHost { ips: vec![IpAddr::V6(Ipv6Addr::LOCALHOST)], from_cache: false });
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(cache.cached_len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn ttl_expiration_refreshes_entry() {
        let cache = DnsCache::new(Duration::from_secs(60), 16);
        let calls = Arc::new(AtomicUsize::new(0));
        let ip1 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let ip2 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));

        let lookup = {
            let calls = Arc::clone(&calls);
            move |_host: String, _port: u16| {
                let calls = Arc::clone(&calls);
                async move {
                    let n = calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![if n == 0 { ip1 } else { ip2 }])
                }
            }
        };

        let first = cache.resolve_ips_with("db.corp.local", 3306, lookup.clone()).await.unwrap();
        assert_eq!(first, ResolvedHost { ips: vec![ip1], from_cache: false });

        tokio::time::advance(Duration::from_secs(59)).await;
        let hit = cache.resolve_ips_with("db.corp.local", 3306, lookup.clone()).await.unwrap();
        assert_eq!(hit, ResolvedHost { ips: vec![ip1], from_cache: true });
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        tokio::time::advance(Duration::from_secs(2)).await;
        let refreshed = cache.resolve_ips_with("db.corp.local", 3306, lookup).await.unwrap();
        assert_eq!(refreshed, ResolvedHost { ips: vec![ip2], from_cache: false });
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn bounded_capacity_evicts_least_recently_used_entry() {
        let cache = DnsCache::new(Duration::from_secs(60), 2);
        let ip_a = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let ip_b = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));
        let ip_c = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 3));

        cache.resolve_ips_with("a.local", 3306, move |_, _| async move { Ok(vec![ip_a]) }).await.unwrap();
        tokio::time::advance(Duration::from_secs(1)).await;
        cache.resolve_ips_with("b.local", 3306, move |_, _| async move { Ok(vec![ip_b]) }).await.unwrap();
        tokio::time::advance(Duration::from_secs(1)).await;
        // Touch `a.local` so `b.local` becomes least recently used.
        let hit_a = cache.resolve_ips_with("a.local", 3306, move |_, _| async move { Ok(vec![ip_c]) }).await.unwrap();
        assert!(hit_a.from_cache);
        tokio::time::advance(Duration::from_secs(1)).await;

        cache.resolve_ips_with("c.local", 3306, move |_, _| async move { Ok(vec![ip_c]) }).await.unwrap();
        assert_eq!(cache.cached_len(), 2);

        let still_a = cache.resolve_ips_with("a.local", 3306, move |_, _| async move { Ok(vec![ip_c]) }).await.unwrap();
        assert!(still_a.from_cache);
        let evicted_b =
            cache.resolve_ips_with("b.local", 3306, move |_, _| async move { Ok(vec![ip_b]) }).await.unwrap();
        assert!(!evicted_b.from_cache);
    }

    #[tokio::test]
    async fn concurrent_lookups_deduplicate_into_single_flight() {
        let cache = Arc::new(DnsCache::new(Duration::from_secs(60), 16));
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let ip = IpAddr::V4(Ipv4Addr::new(10, 2, 3, 4));

        let mut tasks = Vec::new();
        for _ in 0..8 {
            let cache = Arc::clone(&cache);
            let calls = Arc::clone(&calls);
            let started = Arc::clone(&started);
            let release = Arc::clone(&release);
            tasks.push(tokio::spawn(async move {
                cache
                    .resolve_ips_with("shared.corp.local", 3306, move |_, _| async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        started.notify_one();
                        release.notified().await;
                        Ok(vec![ip])
                    })
                    .await
                    .unwrap()
            }));
        }

        started.notified().await;
        tokio::task::yield_now().await;
        release.notify_waiters();

        for task in tasks {
            let resolved = task.await.unwrap();
            assert_eq!(resolved.ips, vec![ip]);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cancelling_first_waiter_does_not_abort_shared_lookup() {
        let cache = Arc::new(DnsCache::new(Duration::from_secs(60), 16));
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let ip = IpAddr::V4(Ipv4Addr::new(10, 5, 6, 7));

        let first_cache = Arc::clone(&cache);
        let first_started = Arc::clone(&started);
        let first_release = Arc::clone(&release);
        let first_task = tokio::spawn(async move {
            first_cache
                .resolve_ips_with("cancel.corp.local", 3306, move |_, _| async move {
                    first_started.notify_one();
                    first_release.notified().await;
                    Ok(vec![ip])
                })
                .await
        });

        started.notified().await;

        let second_cache = Arc::clone(&cache);
        let second_task = tokio::spawn(async move {
            second_cache
                .resolve_ips_with("cancel.corp.local", 3306, move |_, _| async move {
                    panic!("second caller must join the in-flight lookup");
                })
                .await
        });

        tokio::task::yield_now().await;
        first_task.abort();
        let _ = first_task.await;

        release.notify_one();
        let resolved = second_task.await.unwrap().unwrap();
        assert_eq!(resolved, ResolvedHost { ips: vec![ip], from_cache: false });

        let cached = cache
            .resolve_ips_with("cancel.corp.local", 3306, |_, _| async move { panic!("should hit cache") })
            .await
            .unwrap();
        assert_eq!(cached, ResolvedHost { ips: vec![ip], from_cache: true });
    }

    #[tokio::test]
    async fn invalidation_blocks_older_in_flight_lookup_from_repopulating_stale_ip() {
        let cache = Arc::new(DnsCache::new(Duration::from_secs(60), 16));
        let stale_started = Arc::new(Notify::new());
        let stale_release = Arc::new(Notify::new());
        let stale_ip = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let fresh_ip = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));

        let c1 = Arc::clone(&cache);
        let s1 = Arc::clone(&stale_started);
        let r1 = Arc::clone(&stale_release);
        let stale_task = tokio::spawn(async move {
            c1.resolve_ips_with("rotate.corp.local", 3306, move |_, _| async move {
                s1.notify_one();
                r1.notified().await;
                Ok(vec![stale_ip])
            })
            .await
            .unwrap()
        });

        stale_started.notified().await;
        cache.invalidate("rotate.corp.local");

        let fresh = cache
            .resolve_ips_with("rotate.corp.local", 3306, move |_, _| async move { Ok(vec![fresh_ip]) })
            .await
            .unwrap();
        assert_eq!(fresh, ResolvedHost { ips: vec![fresh_ip], from_cache: false });

        stale_release.notify_one();
        let _ = stale_task.await.unwrap();

        let after = cache
            .resolve_ips_with("rotate.corp.local", 3306, |_, _| async move { panic!("fresh entry must remain cached") })
            .await
            .unwrap();
        assert_eq!(after, ResolvedHost { ips: vec![fresh_ip], from_cache: true });
    }

    #[tokio::test]
    async fn invalidate_if_matches_does_not_clobber_newer_entry() {
        let cache = DnsCache::new(Duration::from_secs(60), 16);
        let ip1 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1));
        let ip2 = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));

        cache.resolve_ips_with("swap.corp.local", 3306, move |_, _| async move { Ok(vec![ip1]) }).await.unwrap();
        cache.invalidate_if_matches("swap.corp.local", &[ip2]);
        assert_eq!(cache.cached_len(), 1);

        cache.invalidate_if_matches("swap.corp.local", &[ip1]);
        assert_eq!(cache.cached_len(), 0);
    }

    #[tokio::test]
    async fn connect_tcp_evicts_stale_cached_ip_and_retries_fresh_resolution() {
        let cache = DnsCache::new(Duration::from_secs(60), 16);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move { listener.accept().await });

        // Verify direct failure on cold miss evicts the dead entry without double lookup.
        let stale_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let closed_port = stale_listener.local_addr().unwrap().port();
        drop(stale_listener);
        let cold_calls = Arc::new(AtomicUsize::new(0));
        let cold_err = cache
            .connect_tcp_with("dead.corp.local", closed_port, Duration::from_secs(2), {
                let cold_calls = Arc::clone(&cold_calls);
                move |_, _| {
                    let cold_calls = Arc::clone(&cold_calls);
                    async move {
                        cold_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)])
                    }
                }
            })
            .await;
        assert!(cold_err.is_err());
        assert_eq!(cold_calls.load(Ordering::SeqCst), 1);
        assert_eq!(cache.cached_len(), 0);

        // Seed cache with an IP that will fail to connect on `port`, then return
        // `127.0.0.1` on the fresh lookup triggered after cache invalidation.
        let stale_ip = IpAddr::V6(Ipv6Addr::LOCALHOST);
        let live_ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
        cache
            .resolve_ips_with("failover.corp.local", port, move |_, _| async move { Ok(vec![stale_ip]) })
            .await
            .unwrap();

        let refresh_calls = Arc::new(AtomicUsize::new(0));
        let stream = cache
            .connect_tcp_with("failover.corp.local", port, Duration::from_secs(2), {
                let refresh_calls = Arc::clone(&refresh_calls);
                move |_, _| {
                    let refresh_calls = Arc::clone(&refresh_calls);
                    async move {
                        refresh_calls.fetch_add(1, Ordering::SeqCst);
                        Ok(vec![live_ip])
                    }
                }
            })
            .await
            .expect("stale cached IP must invalidate and retry with fresh IP");

        assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(stream.peer_addr().unwrap().ip(), live_ip);
        drop(stream);
        let _ = accept_task.await;
    }
}
