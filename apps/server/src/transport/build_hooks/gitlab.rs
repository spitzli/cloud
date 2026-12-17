use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::HeaderMap;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use url::Url;
use wire::cloud::FailureCode;

use super::{Push, single_header};
use crate::domain::{Error, Result};

const MAX_CLOCK_SKEW: u64 = 300;

#[derive(Deserialize)]
struct Event<'a> {
    object_kind: &'a str,
    event_name: &'a str,
}

#[derive(Deserialize)]
struct GitLabPush {
    project: Project,
    project_id: u64,
    #[serde(rename = "ref")]
    branch: String,
    after: String,
}

#[derive(Deserialize)]
struct Project {
    id: u64,
    web_url: String,
}

pub(super) fn receive<'a>(
    headers: &'a HeaderMap,
    secret: &[u8],
    body: &[u8],
    repository_url: &str,
) -> Result<Option<Push<'a>>> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FailureCode::Unavailable)?
        .as_secs();
    let delivery = verify(headers, secret, body, now)?;
    let event: Event<'_> = serde_json::from_slice(body).map_err(|_| Error::invalid("payload"))?;
    if event.object_kind != "push" || event.event_name != "push" {
        return Ok(None);
    }
    let push: GitLabPush = serde_json::from_slice(body).map_err(|_| Error::invalid("payload"))?;
    if push.project_id != push.project.id || !same_repository(repository_url, &push.project.web_url)
    {
        return Err(FailureCode::Forbidden.into());
    }
    if provider::validate_commit(&push.after) && push.after.bytes().all(|byte| byte == b'0') {
        return Ok(None);
    }
    Ok(Some(Push {
        delivery,
        repository_id: push.project_id,
        branch: push.branch,
        commit: push.after,
    }))
}

fn verify<'a>(headers: &'a HeaderMap, secret: &[u8], body: &[u8], now: u64) -> Result<&'a str> {
    let delivery = single_header(headers, "webhook-id")
        .filter(|id| {
            (1..=96).contains(&id.len())
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
        })
        .ok_or(FailureCode::Unauthenticated)?;
    let timestamp = single_header(headers, "webhook-timestamp")
        .filter(|raw| {
            (1..=20).contains(&raw.len()) && raw.bytes().all(|byte| byte.is_ascii_digit())
        })
        .ok_or(FailureCode::Unauthenticated)?;
    if timestamp
        .parse::<u64>()
        .ok()
        .is_none_or(|value| now.abs_diff(value) > MAX_CLOCK_SKEW)
    {
        return Err(FailureCode::Unauthenticated.into());
    }
    let signatures = single_header(headers, "webhook-signature")
        .filter(|list| list.len() <= 1024)
        .ok_or(FailureCode::Unauthenticated)?;
    let key = secret
        .strip_prefix(b"whsec_")
        .and_then(|value| STANDARD.decode(value).ok())
        .filter(|value| value.len() == 32)
        .ok_or(FailureCode::Unavailable)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).map_err(|_| FailureCode::Unavailable)?;
    mac.update(delivery.as_bytes());
    mac.update(b".");
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(body);
    if !signatures
        .split_ascii_whitespace()
        .filter_map(|signature| signature.strip_prefix("v1,"))
        .filter(|signature| signature.len() == 44)
        .filter_map(|signature| STANDARD.decode(signature).ok())
        .any(|signature| mac.clone().verify_slice(&signature).is_ok())
    {
        return Err(FailureCode::Unauthenticated.into());
    }
    Ok(delivery)
}

fn same_repository(configured: &str, signed: &str) -> bool {
    let (Ok(configured), Ok(signed)) = (Url::parse(configured), Url::parse(signed)) else {
        return false;
    };
    let path = configured.path().trim_end_matches('/');
    signed.scheme() == "https"
        && signed.username().is_empty()
        && signed.password().is_none()
        && signed.query().is_none()
        && signed.fragment().is_none()
        && signed.origin() == configured.origin()
        && signed.path().trim_end_matches('/') == path.strip_suffix(".git").unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn binds_signature_to_the_exact_delivery_timestamp_and_raw_body() {
        let key = [47; 32];
        let secret = format!("whsec_{}", STANDARD.encode(key));
        let body = b"{ \"ref\": \"refs/heads/main\" }";
        let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
        mac.update(b"hook-1.1000.");
        mac.update(body);
        let signature = format!(
            "v1,{} v1,{}",
            STANDARD.encode([0; 32]),
            STANDARD.encode(mac.finalize().into_bytes())
        );
        let mut headers = HeaderMap::new();
        headers.insert("webhook-id", HeaderValue::from_static("hook-1"));
        headers.insert("webhook-timestamp", HeaderValue::from_static("1000"));
        headers.insert(
            "webhook-signature",
            HeaderValue::from_str(&signature).unwrap(),
        );
        assert_eq!(
            verify(&headers, secret.as_bytes(), body, 1000).unwrap(),
            "hook-1"
        );
        assert!(verify(&headers, secret.as_bytes(), body, 1301).is_err());
        assert!(verify(&headers, secret.as_bytes(), body, 699).is_err());
        assert!(
            verify(
                &headers,
                secret.as_bytes(),
                b"{\"ref\":\"refs/heads/main\"}",
                1000
            )
            .is_err()
        );
        headers.append("webhook-timestamp", HeaderValue::from_static("1000"));
        assert!(verify(&headers, secret.as_bytes(), body, 1000).is_err());
    }

    #[test]
    fn checks_the_full_self_managed_repository_url() {
        let remote = "https://git.example.test:8443/gitlab/teams/subgroup/app.git";
        assert!(same_repository(
            remote,
            "https://git.example.test:8443/gitlab/teams/subgroup/app"
        ));
        for other in [
            "https://git.example.test/gitlab/teams/subgroup/app",
            "https://git.example.test:8443/gitlab/teams/other/app",
            "https://git.example.test:8443/gitlab/teams/subgroup/app?hint=1",
            "https://user@git.example.test:8443/gitlab/teams/subgroup/app",
        ] {
            assert!(!same_repository(remote, other));
        }
    }
}
