//! Checks that a Core server speaks an API protocol this CLI supports.
//!
//! Protocol numbers describe wire behavior and are independent of product
//! versions. See "API protocol" in `docs/development.md` before changing them.

use std::time::Duration;

use anyhow::{Context as _, ensure};
use reqwest::{Client, StatusCode};
use serde::Deserialize;

const PATH: &str = "/.well-known/spitzli-api";
const API: &str = "spitzli.core";
const SUPPORTED: Range = Range {
    minimum: 1,
    current: 1,
};
const MAX_BODY: usize = 16 * 1024;

// Unknown fields stay allowed so servers can extend the document.
#[derive(Deserialize)]
struct Metadata {
    api: String,
    protocol: Range,
}

#[derive(Clone, Copy, Deserialize)]
struct Range {
    minimum: u32,
    current: u32,
}

impl std::fmt::Display for Range {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.minimum == self.current {
            write!(f, "{}", self.current)
        } else {
            write!(f, "{} to {}", self.minimum, self.current)
        }
    }
}

fn compatible(cli: Range, server: Range) -> anyhow::Result<()> {
    ensure!(
        server.minimum <= server.current,
        "the server sent an invalid API protocol range"
    );
    ensure!(
        server.minimum <= cli.current,
        "incompatible API protocol: the server supports {server}, this CLI supports {cli}; upgrade the CLI"
    );
    ensure!(
        server.current >= cli.minimum,
        "incompatible API protocol: the server supports {server}, this CLI supports {cli}; upgrade the server or use an older CLI"
    );
    Ok(())
}

/// HTTP client for commands that otherwise use gRPC. Like the gRPC channel it
/// ignores proxy variables.
pub fn client(ca: Option<&[u8]>) -> anyhow::Result<Client> {
    let mut builder = Client::builder()
        .no_proxy()
        .connect_timeout(spitzli_cloud_sdk::CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    if let Some(pem) = ca {
        builder = builder.add_root_certificate(reqwest::Certificate::from_pem(pem)?);
    }
    Ok(builder.build()?)
}

/// Reads the public metadata without credentials. Call this before sending any.
pub async fn check(client: &Client, endpoint: &str) -> anyhow::Result<()> {
    let url = spitzli_cloud_sdk::origin(endpoint)?.join(PATH)?;
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .context("could not reach the server to check its API protocol")?;
    ensure!(
        response.status() != StatusCode::NOT_FOUND,
        "the server does not publish its API protocol; it is older than this CLI supports or is not a Spitzli Core API. Check the endpoint, upgrade the server or use an older CLI"
    );
    ensure!(
        response.status() == StatusCode::OK,
        "could not check the server's API protocol (HTTP {})",
        response.status().as_u16()
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .context("the server's API protocol response was interrupted")?
    {
        ensure!(
            bytes.len() + chunk.len() <= MAX_BODY,
            "the server's API protocol response is too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    let metadata = serde_json::from_slice::<Metadata>(&bytes)
        .ok()
        .filter(|metadata| metadata.api == API)
        .context("the endpoint is not a Spitzli Core API; check --endpoint")?;
    compatible(SUPPORTED, metadata.protocol)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_ranges_are_compatible() {
        let range = |minimum, current| Range { minimum, current };
        for (cli, server, error) in [
            (range(1, 1), range(1, 1), None),
            (range(1, 2), range(2, 5), None),
            (range(3, 4), range(1, 3), None),
            (range(1, 2), range(3, 4), Some("; upgrade the CLI")),
            (range(3, 3), range(1, 2), Some("; upgrade the server")),
            (range(1, 3), range(3, 2), Some("invalid")),
        ] {
            match (compatible(cli, server), error) {
                (Ok(()), None) => {}
                (Err(actual), Some(expected)) => {
                    assert!(actual.to_string().contains(expected), "{actual}");
                }
                (result, _) => panic!("CLI {cli}, server {server}: {result:?}"),
            }
        }
    }
}
