use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use wire::cloud::FailureCode;

use super::{Push, single_header};
use crate::domain::{Error, Result};

#[derive(Deserialize)]
struct GitHubPush {
    repository: Repository,
    #[serde(rename = "ref")]
    branch: String,
    after: String,
    deleted: bool,
}

#[derive(Deserialize)]
struct Repository {
    id: u64,
}

pub(super) fn receive<'a>(
    headers: &'a HeaderMap,
    secret: &[u8],
    body: &[u8],
) -> Result<Option<Push<'a>>> {
    let signature = single_header(headers, "x-hub-signature-256")
        .and_then(|value| value.strip_prefix("sha256="))
        .filter(|value| value.len() == 64)
        .ok_or(FailureCode::Unauthenticated)?;
    let mut tag = [0; 32];
    hex::decode_to_slice(signature, &mut tag).map_err(|_| FailureCode::Unauthenticated)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).map_err(|_| FailureCode::Unavailable)?;
    mac.update(body);
    mac.verify_slice(&tag)
        .map_err(|_| FailureCode::Unauthenticated)?;
    let event = single_header(headers, "x-github-event").ok_or_else(|| Error::invalid("event"))?;
    if event != "push" {
        return Ok(None);
    }
    let delivery = single_header(headers, "x-github-delivery")
        .filter(|value| {
            value.len() == 36
                && value.split('-').map(str::len).eq([8, 4, 4, 4, 12])
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9' | b'-'))
        })
        .ok_or_else(|| Error::invalid("delivery"))?;
    let push: GitHubPush = serde_json::from_slice(body).map_err(|_| Error::invalid("payload"))?;
    if push.deleted {
        return Ok(None);
    }
    Ok(Some(Push {
        delivery,
        repository_id: push.repository.id,
        branch: push.branch,
        commit: push.after,
    }))
}
