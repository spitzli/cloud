use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::{Duration, Instant},
};

use axum::http::HeaderMap;
use parking_lot::Mutex;
use url::{Host, Url};
use zeroize::Zeroizing;

/// Secret byte buffer that is zeroed on drop.
pub type SecretBytes = Zeroizing<Vec<u8>>;

/// Maximum number of HTTP redirects allowed for user-supplied outbound URLs.
pub const MAX_OUTBOUND_REDIRECTS: usize = 5;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SsrfError {
    #[error("unsupported URL scheme")]
    UnsupportedScheme,
    #[error("URL is missing a host")]
    MissingHost,
    #[error("destination IP address is not allowed")]
    DisallowedIp,
    #[error("failed to resolve destination host")]
    ResolutionFailed,
}

/// Returns `true` if `ip` belongs to a non-public or special-purpose range
/// (loopback, RFC1918, link-local, CGNAT, multicast, ULA, site-local, NAT64,
/// 6to4, IPv4-mapped/compatible, unspecified, or broadcast).
pub fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        IpAddr::V6(v6) => is_disallowed_ipv6(v6),
    }
}

fn is_disallowed_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    let is_this_network = a == 0;
    let is_cgnat = a == 100 && (64..=127).contains(&b);
    let is_benchmarking = a == 198 && (18..=19).contains(&b);
    let is_reserved = a >= 240;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_unspecified()
        || ip.is_documentation()
        || is_this_network
        || is_cgnat
        || is_benchmarking
        || is_reserved
}

fn is_disallowed_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_disallowed_ipv4(mapped);
    }
    let segments = ip.segments();
    // IPv4-compatible (::/96, excluding :: and ::1 which are caught below)
    if segments[0..6] == [0, 0, 0, 0, 0, 0] {
        let embedded = Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        );
        return is_disallowed_ipv4(embedded) || ip.is_loopback() || ip.is_unspecified();
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    let is_nat64 = segments[0] == 0x0064 && segments[1] == 0xff9b;
    // 6to4 2002::/16
    let is_6to4 = segments[0] == 0x2002;
    // Site-local fec0::/10 (deprecated)
    let is_site_local = (segments[0] & 0xffc0) == 0xfec0;
    // Unique-local fc00::/7
    let is_unique_local = (segments[0] & 0xfe00) == 0xfc00;
    // Link-local fe80::/10
    let is_link_local = (segments[0] & 0xffc0) == 0xfe80;

    ip.is_loopback()
        || ip.is_multicast()
        || ip.is_unspecified()
        || is_unique_local
        || is_link_local
        || is_site_local
        || is_nat64
        || is_6to4
}

/// Validates the scheme and literal IP (if any) of an outbound URL.
pub fn validate_outbound_url(url: &Url) -> Result<(), SsrfError> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(SsrfError::UnsupportedScheme);
    }
    match url.host() {
        None => Err(SsrfError::MissingHost),
        Some(Host::Ipv4(v4)) if is_disallowed_ipv4(v4) => Err(SsrfError::DisallowedIp),
        Some(Host::Ipv6(v6)) if is_disallowed_ipv6(v6) => Err(SsrfError::DisallowedIp),
        Some(_) => Ok(()),
    }
}

/// Resolves `url`'s host and rejects the target if any resolved address is disallowed.
pub async fn resolve_and_validate_outbound_url(url: &Url) -> Result<Vec<SocketAddr>, SsrfError> {
    validate_outbound_url(url)?;
    let host = url.host_str().ok_or(SsrfError::MissingHost)?;
    let port = url
        .port_or_known_default()
        .ok_or(SsrfError::UnsupportedScheme)?;
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| SsrfError::ResolutionFailed)?
        .collect();
    if addrs.is_empty() {
        return Err(SsrfError::ResolutionFailed);
    }
    if addrs.iter().any(|addr| is_disallowed_ip(addr.ip())) {
        return Err(SsrfError::DisallowedIp);
    }
    Ok(addrs)
}

/// Extracts the client IP address, trusting `X-Real-IP` only when the direct TCP
/// peer is on loopback (`127.0.0.1` / `::1`).
pub fn extract_client_ip(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    if peer.ip().is_loopback()
        && let Some(raw) = headers.get("x-real-ip").and_then(|v| v.to_str().ok())
        && let Ok(parsed) = raw.trim().parse::<IpAddr>()
    {
        return parsed;
    }
    peer.ip()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitDecision {
    Allowed,
    Limited,
    /// Fail-closed signal when the limiter's state cannot be updated safely.
    Unavailable,
}

struct WindowEntry {
    count: u32,
    window_start: Instant,
}

/// Bounded in-memory fixed-window rate limiter with fail-closed overload semantics.
pub struct RateLimiter {
    limit: u32,
    window: Duration,
    max_keys: usize,
    entries: Mutex<HashMap<String, WindowEntry>>,
}

impl RateLimiter {
    pub fn new(limit: u32, window: Duration, max_keys: usize) -> Self {
        Self {
            limit,
            window,
            max_keys: max_keys.max(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn check(&self, key: &str) -> RateLimitDecision {
        let mut entries = self.entries.lock();
        let now = Instant::now();
        if let Some(entry) = entries.get_mut(key) {
            if now.duration_since(entry.window_start) >= self.window {
                entry.count = 1;
                entry.window_start = now;
                return RateLimitDecision::Allowed;
            }
            if entry.count >= self.limit {
                return RateLimitDecision::Limited;
            }
            entry.count += 1;
            return RateLimitDecision::Allowed;
        }
        if entries.len() >= self.max_keys {
            entries.retain(|_, entry| now.duration_since(entry.window_start) < self.window);
            if entries.len() >= self.max_keys {
                return RateLimitDecision::Unavailable;
            }
        }
        entries.insert(
            key.to_string(),
            WindowEntry {
                count: 1,
                window_start: now,
            },
        );
        RateLimitDecision::Allowed
    }

    pub fn limit(&self) -> u32 {
        self.limit
    }

    pub fn window(&self) -> Duration {
        self.window
    }
}

/// Distributed rate limiter that delegates to Dragonfly (atomic Lua `EVALSHA`)
/// when configured, or uses the bounded local `RateLimiter` for single-node setups.
pub enum DistributedRateLimiter {
    Local(RateLimiter),
    #[cfg(feature = "dragonfly")]
    Dragonfly {
        cache: std::sync::Arc<dragonfly_cache_provider::DragonflyCache>,
        limit: u32,
        window_ms: u64,
        prefix: String,
    },
}

impl DistributedRateLimiter {
    pub fn local(limit: u32, window: Duration, max_keys: usize) -> Self {
        Self::Local(RateLimiter::new(limit, window, max_keys))
    }

    #[cfg(feature = "dragonfly")]
    pub fn dragonfly(
        cache: std::sync::Arc<dragonfly_cache_provider::DragonflyCache>,
        limit: u32,
        window: Duration,
        prefix: impl Into<String>,
    ) -> Self {
        Self::Dragonfly {
            cache,
            limit,
            window_ms: window.as_millis().min(u128::from(u64::MAX)) as u64,
            prefix: prefix.into(),
        }
    }

    pub async fn check(&self, key: &str) -> RateLimitDecision {
        match self {
            Self::Local(limiter) => limiter.check(key),
            #[cfg(feature = "dragonfly")]
            Self::Dragonfly {
                cache,
                limit,
                window_ms,
                prefix,
            } => {
                let full_key = format!("{prefix}:{key}");
                match cache.check_rate_limit(&full_key, *limit, *window_ms).await {
                    Ok(true) => RateLimitDecision::Allowed,
                    Ok(false) => RateLimitDecision::Limited,
                    Err(_) => RateLimitDecision::Unavailable,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn ssrf_blocks_private_and_special_ips() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.5.4",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "0.1.2.3",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "fec0::1",
            "64:ff9b::1.2.3.4",
            "2002::1",
            "::ffff:127.0.0.1",
        ] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(is_disallowed_ip(parsed), "expected {ip} to be blocked");
        }
        assert!(!is_disallowed_ip("1.1.1.1".parse().unwrap()));
        assert!(!is_disallowed_ip("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn client_ip_trusts_header_only_from_loopback() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", HeaderValue::from_static("203.0.113.10"));

        let loopback: SocketAddr = "127.0.0.1:4321".parse().unwrap();
        assert_eq!(
            extract_client_ip(loopback, &headers),
            "203.0.113.10".parse::<IpAddr>().unwrap()
        );

        let remote: SocketAddr = "198.51.100.5:4321".parse().unwrap();
        assert_eq!(
            extract_client_ip(remote, &headers),
            "198.51.100.5".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn rate_limiter_enforces_limit_and_fails_closed_at_capacity() {
        let limiter = RateLimiter::new(2, Duration::from_secs(60), 1);
        assert_eq!(limiter.check("ip:1"), RateLimitDecision::Allowed);
        assert_eq!(limiter.check("ip:1"), RateLimitDecision::Allowed);
        assert_eq!(limiter.check("ip:1"), RateLimitDecision::Limited);
        assert_eq!(limiter.check("ip:2"), RateLimitDecision::Unavailable);
    }
}
