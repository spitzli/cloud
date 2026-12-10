use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context as _, ensure};
use serde::Deserialize;
use spitzli_postgres::plugin_deliveries::{Outcome, PluginDeliveries};
use tokio::sync::watch;
use tonic::{
    Request,
    metadata::AsciiMetadataValue,
    transport::{Channel, ClientTlsConfig, Endpoint},
};
use wire::{
    plugin_control::ReleaseRef,
    plugin_events::{
        DeliverEventRequest, DeliveryDisposition, DeliveryReceipt,
        event_consumer_client::EventConsumerClient,
    },
};

const RPC_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    plugin_id: String,
    version: String,
    manifest_sha256: String,
    endpoint: String,
    token_file: PathBuf,
}

impl Settings {
    pub fn resolve_paths(&mut self, directory: &Path) {
        self.token_file = directory.join(&self.token_file);
    }
}

struct Consumer {
    installation: String,
    release: ReleaseRef,
    client: EventConsumerClient<Channel>,
    token: AsciiMetadataValue,
}

fn identifier(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
}

impl Consumer {
    fn open(installation: String, settings: Settings) -> anyhow::Result<Self> {
        ensure!(
            identifier(&installation, 64) && identifier(&settings.plugin_id, 128),
            "invalid event consumer installation or plugin ID"
        );
        ensure!(
            settings.version.len() <= 64 && semver::Version::parse(&settings.version).is_ok(),
            "invalid event consumer version"
        );
        let manifest_sha256 =
            hex::decode(&settings.manifest_sha256).context("invalid consumer release digest")?;
        ensure!(
            manifest_sha256.len() == 32,
            "consumer release digest must contain 32 bytes"
        );
        let url = url::Url::parse(&settings.endpoint)
            .map_err(|_| anyhow::anyhow!("invalid consumer endpoint"))?;
        ensure!(
            url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.path() == "/",
            "event consumer endpoint must be an origin"
        );
        let mut endpoint = Endpoint::from_shared(url.to_string())?
            .connect_timeout(Duration::from_secs(2))
            .timeout(RPC_TIMEOUT);
        match (url.scheme(), url.host()) {
            ("https", Some(_)) => {
                endpoint = endpoint.tls_config(ClientTlsConfig::new().with_native_roots())?
            }
            ("http", Some(url::Host::Ipv4(address))) if address.is_loopback() => {}
            ("http", Some(url::Host::Ipv6(address))) if address.is_loopback() => {}
            _ => anyhow::bail!("consumer endpoint requires HTTPS or a loopback IP"),
        }
        let secret = crate::identity_plugins::credential(&settings.token_file)?;
        ensure!(
            secret.len() >= 32,
            "consumer token must be at least 32 characters"
        );
        let mut token: AsciiMetadataValue = format!("Bearer {secret}").parse()?;
        token.set_sensitive(true);
        Ok(Self {
            installation,
            release: ReleaseRef {
                plugin_id: settings.plugin_id,
                version: settings.version,
                manifest_sha256,
            },
            client: EventConsumerClient::new(endpoint.connect_lazy())
                .max_decoding_message_size(4096),
            token,
        })
    }

    async fn attempt(&mut self, store: &PluginDeliveries) -> anyhow::Result<bool> {
        let Some(claim) = store.claim(&self.installation, &self.release).await? else {
            return Ok(false);
        };
        if !store.admit(&claim).await? {
            return Ok(true);
        }
        let event = server::application::plugin_events::event(&claim.event);
        let mut request = Request::new(DeliverEventRequest {
            delivery_id: format!("{}:{}", claim.subscription, claim.event.operation),
            installation_id: self.installation.clone(),
            release: Some(self.release.clone()),
            attempt: u32::try_from(claim.event.attempt)?,
            event: Some(event),
        });
        request.set_timeout(RPC_TIMEOUT);
        request
            .metadata_mut()
            .insert("authorization", self.token.clone());
        let reply = tokio::time::timeout(RPC_TIMEOUT, self.client.deliver(request))
            .await
            .ok()
            .and_then(Result::ok)
            .map(tonic::Response::into_inner);
        let outcome = disposition(reply, claim.event.attempt);
        let recorded = store.finish(&claim, outcome).await?;
        let state = match outcome {
            Outcome::Acknowledged => "acknowledged",
            Outcome::Rejected => "rejected",
            Outcome::Retry(_) if claim.event.attempt >= 8 => "exhausted",
            Outcome::Retry(_) => "retry",
        };
        tracing::info!(
            installation = %self.installation, subscription = claim.subscription,
            project = claim.event.project, event_id = claim.event.operation,
            request_id = format_args!("{:032x}", claim.event.operation),
            attempt = claim.event.attempt, state, recorded, "plugin event delivery"
        );
        Ok(true)
    }
}

fn disposition(reply: Option<DeliveryReceipt>, attempt: i64) -> Outcome {
    let delay = 1u64 << attempt.clamp(1, 8);
    let Some(reply) = reply else {
        return Outcome::Retry(Duration::from_secs(delay));
    };
    match reply.disposition() {
        DeliveryDisposition::Acknowledged => Outcome::Acknowledged,
        DeliveryDisposition::Rejected => Outcome::Rejected,
        _ => {
            let hinted = reply
                .retry_after
                .map_or(0, |hint| hint.seconds.clamp(0, 300) as u64);
            Outcome::Retry(Duration::from_secs(delay.max(hinted)))
        }
    }
}

pub async fn run(
    configs: BTreeMap<String, Settings>,
    store: PluginDeliveries,
    stop: watch::Receiver<()>,
) -> anyhow::Result<()> {
    ensure!(
        (1..=64).contains(&configs.len()),
        "configure 1–64 plugin event consumers"
    );
    let consumers = configs
        .into_iter()
        .map(|(id, settings)| Consumer::open(id, settings))
        .collect::<Result<Vec<_>, _>>()?;
    let store = std::sync::Arc::new(store);
    let mut workers = tokio::task::JoinSet::new();
    for mut consumer in consumers {
        let store = store.clone();
        let mut stop = stop.clone();
        workers.spawn(async move {
            loop {
                if stop.has_changed().unwrap_or(true) {
                    return;
                }
                match tokio::time::timeout(Duration::from_secs(12), consumer.attempt(&store)).await {
                    Ok(Ok(true)) => continue,
                    Ok(Ok(false)) => {}
                    _ => tracing::warn!(installation = %consumer.installation, "could not checkpoint plugin delivery"),
                }
                tokio::select! {
                    _ = stop.changed() => return,
                    _ = tokio::time::sleep(Duration::from_millis(300)) => {},
                }
            }
        });
    }
    while let Some(worker) = workers.join_next().await {
        worker?;
    }
    Ok(())
}
