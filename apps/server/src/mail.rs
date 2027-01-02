//! Installation-local submission and delivery of platform email.
use std::{
    collections::{BTreeMap, BTreeSet},
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, MultiPart, SinglePart},
    transport::smtp::authentication::Credentials,
};
use plugin_server::secrets::InstallationSecrets;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    hmac,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use spitzli_postgres::mail::{Admission, Job, Outcome, Queue, Submission};
use spitzli_storage::installation_config::{SmtpProfile, SmtpTls, mail_reference, mailbox_address};
use subtle::ConstantTimeEq;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    secret_dir: PathBuf,
    queue_key_ref: String,
    smtp_credentials: Vec<String>,
    smtp_endpoints: BTreeSet<String>,
    #[serde(default)]
    allow_local_plain: bool,
    callers: BTreeMap<String, Grant>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    credential_ref: String,
    sender_address: Option<String>,
    // Exact domains, or '*' for an explicitly trusted transactional service.
    recipient_domains: BTreeSet<String>,
    per_minute: i64,
    plugin: Option<PluginPin>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginPin {
    manifest: PathBuf,
    sha256: String,
}

impl Settings {
    pub fn resolve_paths(&mut self, root: &Path) {
        self.secret_dir = root.join(&self.secret_dir);
        for grant in self.callers.values_mut() {
            if let Some(plugin) = &mut grant.plugin {
                plugin.manifest = root.join(&plugin.manifest);
            }
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MessageInput {
    idempotency_key: String,
    to: String,
    subject: String,
    text: String,
    html: Option<String>,
}

impl MessageInput {
    fn valid(&self) -> bool {
        (1..=96).contains(&self.idempotency_key.len())
            && self
                .idempotency_key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && mailbox_address(&self.to)
            && (1..=200).contains(&self.subject.len())
            && !self.subject.chars().any(char::is_control)
            && self.text.len() <= 32 * 1024
            && self.html.as_ref().is_none_or(|v| v.len() <= 32 * 1024)
            && (!self.text.is_empty() || self.html.as_ref().is_some_and(|v| !v.is_empty()))
            && !self.text.contains('\0')
            && self.html.as_ref().is_none_or(|v| !v.contains('\0'))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SmtpCredential {
    username: String,
    password: String,
}

struct Mail {
    settings: Settings,
    secrets: InstallationSecrets,
    key: LessSafeKey,
    fingerprint: hmac::Key,
    queue: Queue,
}

type Service = Arc<Mail>;

pub async fn serve(
    settings: Settings,
    queue: Queue,
    bind: SocketAddr,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> anyhow::Result<()> {
    ensure!(
        bind.ip().is_loopback(),
        "mail API requires a private loopback listener"
    );
    ensure!(
        (1..=32).contains(&settings.callers.len()) && !settings.smtp_endpoints.is_empty(),
        "invalid mail runtime configuration"
    );
    let mut names = BTreeSet::from([settings.queue_key_ref.as_str()]);
    for credential in &settings.smtp_credentials {
        ensure!(
            names.insert(credential),
            "mail credential references must be distinct"
        );
    }
    let mut required = false;
    for (caller, grant) in &settings.callers {
        ensure!(
            mail_reference(caller)
                && names.insert(&grant.credential_ref)
                && (1..=120).contains(&grant.per_minute)
                && (1..=16).contains(&grant.recipient_domains.len())
                && grant.recipient_domains.iter().all(|domain| domain == "*"
                    || (domain == &domain.to_ascii_lowercase()
                        && mailbox_address(&format!("a@{domain}"))))
                && grant.sender_address.as_deref().is_none_or(mailbox_address),
            "invalid mail caller grant"
        );
        if let Some(pin) = &grant.plugin {
            let bytes = std::fs::read(&pin.manifest).context("read approved plugin manifest")?;
            ensure!(
                bytes.len() <= 64 * 1024 && hex::encode(Sha256::digest(&bytes)) == pin.sha256,
                "mail plugin manifest pin mismatch"
            );
            let manifest: provider::registry::PluginManifest = yaml_serde::from_slice(&bytes)
                .map_err(|_| anyhow::anyhow!("invalid mail plugin manifest"))?;
            manifest.check_host(&provider::registry::HostVersions::current())?;
            let declaration = manifest.mail.context("plugin has no email declaration")?;
            ensure!(
                manifest.name == *caller && !grant.recipient_domains.contains("*"),
                "plugin mail grant requires explicit recipient domains and matching identity"
            );
            required |= declaration.required;
        }
    }
    let secrets = InstallationSecrets::mount(&settings.secret_dir, names)?;
    let key = secrets.read(&settings.queue_key_ref).await?;
    let key = hex::decode(key.expose().trim_ascii_end())
        .context("mail queue key must be 32 bytes encoded as hexadecimal")?;
    let cipher = LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &key)
            .map_err(|_| anyhow::anyhow!("invalid mail queue key"))?,
    );
    let fingerprint = hmac::Key::new(
        hmac::HMAC_SHA256,
        hmac::sign(
            &hmac::Key::new(hmac::HMAC_SHA256, &key),
            b"spitzli:mail:idempotency",
        )
        .as_ref(),
    );
    let mail = Arc::new(Mail {
        settings,
        secrets,
        key: cipher,
        fingerprint,
        queue,
    });
    ensure!(
        !required || mail.profile().await.is_ok(),
        "a configured plugin requires a valid SMTP profile"
    );
    let router = Router::new()
        .route("/healthz", get(|| async { StatusCode::NO_CONTENT }))
        .route("/internal/v1/mail/{caller}/messages", post(submit))
        .route("/internal/v1/mail/{caller}/messages/{id}", get(status))
        .layer(DefaultBodyLimit::max(96 * 1024))
        .with_state(mail.clone());
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let (closing, stopped) = tokio::sync::watch::channel(false);
    let worker = tokio::spawn(deliver_loop(mail, stopped));
    let result = axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            shutdown.await;
            closing.send_replace(true);
        })
        .await;
    let _ = worker.await;
    Ok(result?)
}

impl Mail {
    async fn profile(&self) -> anyhow::Result<(SmtpProfile, Option<SmtpCredential>)> {
        let profile = self.queue.profile().await?.context("no SMTP profile")?;
        ensure!(
            self.settings
                .smtp_endpoints
                .contains(&format!("{}:{}", profile.host, profile.port)),
            "SMTP endpoint not approved"
        );
        ensure!(
            profile.tls != SmtpTls::LocalPlain || self.settings.allow_local_plain,
            "cleartext SMTP is restricted to the sandbox"
        );
        ensure!(
            profile
                .credential_ref
                .as_ref()
                .is_none_or(|name| self.settings.smtp_credentials.contains(name)),
            "SMTP credential reference not approved"
        );
        let secret = if let Some(reference) = &profile.credential_ref {
            let value = self.secrets.read(reference).await?;
            let credentials: SmtpCredential = serde_json::from_slice(value.expose())
                .map_err(|_| anyhow::anyhow!("invalid SMTP credential"))?;
            ensure!(
                [&credentials.username, &credentials.password]
                    .into_iter()
                    .all(|field| (1..=1024).contains(&field.len())
                        && !field.chars().any(char::is_control)),
                "invalid SMTP credential"
            );
            Some(credentials)
        } else {
            None
        };
        Ok((profile, secret))
    }

    async fn authenticate(&self, caller: &str, headers: &HeaderMap) -> Option<&Grant> {
        let grant = self.settings.callers.get(caller)?;
        let sent = headers
            .get(header::AUTHORIZATION)?
            .as_bytes()
            .strip_prefix(b"Bearer ")?;
        let expected = self.secrets.read(&grant.credential_ref).await.ok()?;
        let expected = expected.expose().trim_ascii_end();
        if expected.len() < 32 || expected.len() > 1024 || !bool::from(expected.ct_eq(sent)) {
            return None;
        }
        Some(grant)
    }
}

fn response(code: StatusCode, message: impl IntoResponse) -> Response {
    let mut response = message.into_response();
    *response.status_mut() = code;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

fn seal(mail: &Mail, id: &str, caller: &str, mut payload: Vec<u8>) -> anyhow::Result<Vec<u8>> {
    let mut nonce = [0; 12];
    getrandom::fill(&mut nonce).map_err(|_| anyhow::anyhow!("mail nonce unavailable"))?;
    mail.key
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(format!("{caller}/{id}")),
            &mut payload,
        )
        .map_err(|_| anyhow::anyhow!("mail encryption failed"))?;
    let mut stored = nonce.to_vec();
    stored.append(&mut payload);
    Ok(stored)
}

async fn submit(
    State(mail): State<Service>,
    RoutePath(caller): RoutePath<String>,
    headers: HeaderMap,
    Json(input): Json<MessageInput>,
) -> Response {
    let Some(grant) = mail.authenticate(&caller, &headers).await else {
        return response(StatusCode::UNAUTHORIZED, ());
    };
    if !input.valid() {
        return response(StatusCode::BAD_REQUEST, ());
    }
    let domain = input.to.split_once('@').unwrap().1.to_ascii_lowercase();
    if !(grant.recipient_domains.contains("*") || grant.recipient_domains.contains(&domain)) {
        return response(StatusCode::FORBIDDEN, ());
    }
    let Ok((profile, _)) = mail.profile().await else {
        return response(StatusCode::SERVICE_UNAVAILABLE, ());
    };
    if grant
        .sender_address
        .as_ref()
        .is_some_and(|sender| sender != &profile.sender_address)
    {
        return response(StatusCode::FORBIDDEN, ());
    }
    let mut request_id = [0; 16];
    if getrandom::fill(&mut request_id).is_err() {
        return response(StatusCode::SERVICE_UNAVAILABLE, ());
    }
    let id = hex::encode(request_id);
    let Ok(serialized) = serde_json::to_vec(&input) else {
        return response(StatusCode::BAD_REQUEST, ());
    };
    let idempotency =
        hex::encode(hmac::sign(&mail.fingerprint, input.idempotency_key.as_bytes()).as_ref());
    let signature = hmac::sign(&mail.fingerprint, &serialized);
    let Ok(payload) = seal(&mail, &id, &caller, serialized) else {
        return response(StatusCode::SERVICE_UNAVAILABLE, ());
    };
    match mail
        .queue
        .admit(Submission {
            id: &id,
            caller: &caller,
            key: &idempotency,
            fingerprint: signature.as_ref(),
            key_id: &mail.settings.queue_key_ref,
            payload: &payload,
            rate: grant.per_minute,
        })
        .await
    {
        Ok(Admission::Accepted(id)) => {
            tracing::info!(%id, %caller, "mail admitted");
            response(StatusCode::ACCEPTED, Json(json!({"id":id})))
        }
        Ok(Admission::Conflict) => response(StatusCode::CONFLICT, ()),
        Ok(Admission::Busy) => response(StatusCode::TOO_MANY_REQUESTS, ()),
        Err(_) => response(StatusCode::SERVICE_UNAVAILABLE, ()),
    }
}

async fn status(
    State(mail): State<Service>,
    RoutePath((caller, id)): RoutePath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if mail.authenticate(&caller, &headers).await.is_none() {
        return response(StatusCode::UNAUTHORIZED, ());
    }
    match mail.queue.status(&caller, &id).await {
        Ok(Some(state)) => response(StatusCode::OK, Json(json!({"state":state}))),
        Ok(None) => response(StatusCode::NOT_FOUND, ()),
        Err(_) => response(StatusCode::SERVICE_UNAVAILABLE, ()),
    }
}

async fn deliver_loop(mail: Service, mut stop: tokio::sync::watch::Receiver<bool>) {
    loop {
        if *stop.borrow() {
            return;
        }
        if let Ok(Some(mut job)) = mail.queue.claim().await {
            let outcome = send(&mail, &mut job).await.unwrap_or(Outcome::Failed);
            let result = match outcome {
                Outcome::Accepted => "accepted",
                Outcome::Failed => "failed",
                Outcome::Unknown => "unknown",
                Outcome::Retry => "retry",
            };
            if matches!(mail.queue.finish(&job, outcome).await, Ok(true)) {
                tracing::info!(id=%job.id, caller=%job.caller, outcome=result, "mail delivery recorded");
            }
        } else {
            tokio::select! { _ = stop.changed() => return, _ = tokio::time::sleep(Duration::from_millis(700)) => {} }
        }
    }
}

async fn send(mail: &Mail, job: &mut Job) -> anyhow::Result<Outcome> {
    let (profile, credential) = match mail.profile().await {
        Ok(resolved) => resolved,
        Err(_) => return Ok(Outcome::Retry),
    };
    let Some(grant) = mail.settings.callers.get(&job.caller) else {
        return Ok(Outcome::Failed);
    };
    ensure!(
        job.key_id == mail.settings.queue_key_ref && job.payload.len() >= 28,
        "mail key or payload unavailable"
    );
    let (prefix, ciphertext) = job.payload.split_at_mut(12);
    let clear = mail
        .key
        .open_in_place(
            Nonce::try_assume_unique_for_key(prefix)
                .map_err(|_| anyhow::anyhow!("invalid mail nonce"))?,
            Aad::from(format!("{}/{}", job.caller, job.id)),
            ciphertext,
        )
        .map_err(|_| anyhow::anyhow!("mail authentication failed"))?;
    let input: MessageInput =
        serde_json::from_slice(clear).map_err(|_| anyhow::anyhow!("invalid stored mail"))?;
    let domain = input
        .to
        .split_once('@')
        .context("invalid stored recipient")?
        .1
        .to_ascii_lowercase();
    ensure!(
        input.valid()
            && (grant.recipient_domains.contains("*") || grant.recipient_domains.contains(&domain))
            && grant
                .sender_address
                .as_ref()
                .is_none_or(|sender| sender == &profile.sender_address),
        "mail policy changed"
    );
    let mut transport = match profile.tls {
        SmtpTls::Starttls => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&profile.host)?,
        SmtpTls::Implicit => AsyncSmtpTransport::<Tokio1Executor>::relay(&profile.host)?,
        SmtpTls::LocalPlain => {
            AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&profile.host)
        }
    }
    .port(profile.port)
    .timeout(Some(Duration::from_secs(8)));
    if let Some(credential) = credential {
        transport =
            transport.credentials(Credentials::new(credential.username, credential.password));
    }
    let sender_domain = profile.sender_address.split_once('@').unwrap().1;
    let builder = Message::builder()
        .message_id(Some(format!("<{}@{}>", job.id, sender_domain)))
        .from(Mailbox::new(
            Some(profile.sender_name),
            profile.sender_address.parse()?,
        ))
        .to(input.to.parse()?)
        .subject(input.subject);
    let message = if let Some(html) = input.html {
        builder.multipart(
            MultiPart::alternative()
                .singlepart(SinglePart::plain(input.text))
                .singlepart(SinglePart::html(html)),
        )?
    } else {
        builder.singlepart(SinglePart::plain(input.text))?
    };
    Ok(
        match tokio::time::timeout(Duration::from_secs(15), transport.build().send(message)).await {
            Ok(Ok(_)) => Outcome::Accepted,
            Ok(Err(error)) if error.is_transient() => Outcome::Retry,
            Ok(Err(error)) if error.is_permanent() => Outcome::Failed,
            _ => Outcome::Unknown,
        },
    )
}
