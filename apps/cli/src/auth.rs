#[cfg(unix)]
use std::{
    fs::File,
    os::unix::fs::{MetadataExt as _, PermissionsExt as _},
};
#[cfg(windows)]
mod windows;

use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context as _, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest as _, Sha256};
use spitzli_cloud_sdk::{Client, origin};
use tokio::sync::oneshot;
use url::Url;

use crate::{Format, auth_callback::CallbackFlow, output};

const MAX_FILE_BYTES: usize = 256 * 1024;

pub const HOSTED_ISSUER: &str = "https://auth.spitzli.cloud";
pub const HOSTED_ENDPOINT: &str = "https://api.spitzli.cloud/";
pub const HOSTED_CLIENT: &str = "403471924639826107";
pub const HOSTED_SCOPE: &str =
    "openid email profile urn:zitadel:iam:org:project:id:403471831660495035:aud";
pub const HOSTED_PORT: u16 = 8976;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Session {
    endpoint: Option<String>,
    access_token: String,
    expires_at: u64,
    #[serde(default)]
    issuer: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    selection: Selection,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub project: Option<String>,
    pub workspace: Option<String>,
}

impl Selection {
    pub fn set_workspace(&mut self, workspace: Option<String>) {
        if self.workspace != workspace {
            self.workspace = workspace;
            self.project = None;
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sessions {
    active: Option<String>,
    accounts: std::collections::BTreeMap<String, Session>,
}

#[derive(Serialize)]
pub struct Account {
    pub id: String,
    pub account: String,
    pub issuer: String,
    pub endpoint: Option<String>,
    pub active: bool,
    pub expired: bool,
}

impl Session {
    fn label(&self) -> &str {
        self.email.as_deref().unwrap_or(&self.subject)
    }

    fn effective_endpoint(&self) -> Option<&str> {
        self.endpoint.as_deref().or_else(|| {
            let issuer = self.issuer.strip_suffix('/').unwrap_or(&self.issuer);
            (issuer == HOSTED_ISSUER && self.client_id == HOSTED_CLIENT).then_some(HOSTED_ENDPOINT)
        })
    }
}

pub fn path(explicit: Option<PathBuf>) -> anyhow::Result<PathBuf> {
    let path = if let Some(path) = explicit {
        path
    } else {
        #[cfg(windows)]
        let root = std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .context("set --session-file or configure LOCALAPPDATA")?;
        #[cfg(unix)]
        let root = std::env::var_os("XDG_STATE_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join(".local/state"))
            })
            .context("set --session-file or configure the user's home directory")?;
        root.join("spitzli/session.json")
    };
    Ok(std::path::absolute(path)?)
}

#[cfg(unix)]
fn open_private(path: &Path, require_owner: bool) -> anyhow::Result<File> {
    use rustix::fs::{Mode, OFlags, open};
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let file =
        File::from(open(path, flags, Mode::empty()).context("open private credential file")?);
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file() && metadata.permissions().mode() & 0o077 == 0,
        "credential file must be a regular file readable only by its owner"
    );
    ensure!(
        !require_owner || metadata.uid() == rustix::process::geteuid().as_raw(),
        "credential file must belong to this user"
    );
    Ok(file)
}

fn private_read(path: &Path, require_owner: bool) -> anyhow::Result<Vec<u8>> {
    #[cfg(unix)]
    let file = open_private(path, require_owner)?;
    #[cfg(windows)]
    let file = windows::open_private(path, require_owner)?;
    let mut buffer = Vec::new();
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut buffer)?;
    ensure!(
        buffer.len() <= MAX_FILE_BYTES,
        "credential file exceeds size limit"
    );
    Ok(buffer)
}

pub fn read_token(path: &Path) -> anyhow::Result<String> {
    decode_token(private_read(path, false)?)
}

pub fn read_operator_token(path: &Path) -> anyhow::Result<String> {
    decode_token(private_read(path, true)?)
}

fn decode_token(bytes: Vec<u8>) -> anyhow::Result<String> {
    let mut token =
        String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("invalid credential encoding"))?;
    token.truncate(token.trim_end_matches(['\r', '\n']).len());
    Ok(token)
}

fn now() -> anyhow::Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}

fn read_sessions(path: &Path) -> anyhow::Result<Sessions> {
    if path
        .symlink_metadata()
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(Sessions::default());
    }
    let bytes = private_read(path, false)?;
    if let Ok(store) = serde_json::from_slice::<Sessions>(&bytes) {
        return Ok(store);
    }
    let mut legacy: Session =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid saved sessions"))?;
    legacy.subject = "legacy".into();
    Ok(Sessions {
        active: Some("legacy".into()),
        accounts: [("legacy".into(), legacy)].into(),
    })
}

fn account_id<'a>(store: &'a Sessions, selector: Option<&str>) -> anyhow::Result<&'a str> {
    let Some(selector) = selector else {
        return store
            .active
            .as_deref()
            .context("no active account; run spitzli auth login");
    };
    if let Some((id, _)) = store.accounts.get_key_value(selector) {
        return Ok(id);
    }
    let mut matching = store
        .accounts
        .iter()
        .filter(|(_, session)| session.label() == selector);
    let id = matching
        .next()
        .map(|(id, _)| id.as_str())
        .context("account is not saved")?;
    ensure!(
        matching.next().is_none(),
        "multiple saved accounts match; select by ID from spitzli auth list"
    );
    Ok(id)
}

pub fn load(
    path: &Path,
    endpoint: Option<&str>,
    selector: Option<&str>,
) -> anyhow::Result<(String, String, Selection)> {
    let store = read_sessions(path)?;
    let session = store
        .accounts
        .get(account_id(&store, selector)?)
        .context("no saved session for this account; run spitzli auth login")?;
    ensure!(
        session.expires_at > now()?,
        "saved session expired; run spitzli auth login again"
    );
    let bound = session
        .effective_endpoint()
        .context("this profile has no configured Core endpoint; sign in with --endpoint")?;
    if let Some(endpoint) = endpoint {
        ensure!(
            origin(endpoint)?.as_str() == bound,
            "saved session belongs to another endpoint; sign in for the selected endpoint"
        );
    }
    Ok((
        bound.to_owned(),
        session.access_token.clone(),
        session.selection.clone(),
    ))
}

/// Local defaults belong to the same saved identity and endpoint as the token.
pub fn selection(path: &Path, account: Option<&str>) -> anyhow::Result<Selection> {
    let store = read_sessions(path)?;
    let id = account_id(&store, account)?;
    Ok(store
        .accounts
        .get(id)
        .context("account is not saved")?
        .selection
        .clone())
}

pub fn edit_selection(
    path: &Path,
    account: Option<&str>,
    edit: impl FnOnce(&mut Selection),
) -> anyhow::Result<()> {
    update(path, |store| {
        let id = account_id(store, account)?.to_owned();
        let session = store
            .accounts
            .get_mut(&id)
            .context("account is not saved")?;
        edit(&mut session.selection);
        Ok(())
    })
}

pub fn accounts(path: &Path) -> anyhow::Result<Vec<Account>> {
    let store = read_sessions(path)?;
    let timestamp = now()?;
    Ok(store
        .accounts
        .into_iter()
        .map(|(id, session)| Account {
            account: session.label().to_owned(),
            active: store.active.as_deref() == Some(id.as_str()),
            expired: session.expires_at <= timestamp,
            endpoint: session.effective_endpoint().map(str::to_owned),
            issuer: session.issuer,
            id,
        })
        .collect())
}

pub fn select(path: &Path, account: &str) -> anyhow::Result<()> {
    update(path, |store| {
        let id = account_id(store, Some(account))?.to_owned();
        store.active = Some(id);
        Ok(())
    })
}

pub fn logout(path: &Path, account: Option<&str>) -> anyhow::Result<Option<String>> {
    if path
        .symlink_metadata()
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(None);
    }
    let mut removed = None;
    update(path, |store| {
        if store.accounts.is_empty() || (account.is_none() && store.active.is_none()) {
            return Ok(());
        }
        let id = account_id(store, account)?.to_owned();
        removed = store
            .accounts
            .remove(&id)
            .map(|session| session.label().to_owned());
        if store.active.as_deref() == Some(&id) {
            store.active = None;
        }
        Ok(())
    })?;
    Ok(removed)
}

fn update(
    path: &Path,
    modify: impl FnOnce(&mut Sessions) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let parent = path.parent().context("invalid session path")?;
    let mut directory = fs::DirBuilder::new();
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
        directory.mode(0o700);
        options.mode(0o600);
    }
    directory.recursive(true).create(parent)?;
    let lock = options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_added_extension("lock"))?;
    lock.lock()?;
    let mut store = read_sessions(path)?;
    modify(&mut store)?;
    let bytes = serde_json::to_vec(&store)?;
    ensure!(
        bytes.len() <= MAX_FILE_BYTES,
        "account store is full; remove unused accounts"
    );
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(windows)]
    windows::protect(file.path())?;
    #[cfg(unix)]
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(&bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|err| err.error)?;
    Ok(())
}

pub struct Login {
    pub path: PathBuf,
    pub endpoint: Option<String>,
    pub issuer: String,
    pub client_id: String,
    pub scope: String,
    pub resource: Option<String>,
    pub port: u16,
    pub ca_file: Option<PathBuf>,
    pub no_browser: bool,
    pub open_guide: bool,
    pub format: Format,
    pub login_hint: Option<String>,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    userinfo_endpoint: String,
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    token_type: String,
    expires_in: u64,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    email: Option<String>,
    #[serde(default)]
    email_verified: bool,
}

fn random_string() -> anyhow::Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("secure random source unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn checked_url(value: &str) -> anyhow::Result<Url> {
    let url = Url::parse(value).map_err(|_| anyhow::anyhow!("invalid OIDC endpoint URL"))?;
    ensure!(
        !value.chars().any(char::is_control)
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid OIDC endpoint URL"
    );
    let mut base = url.clone();
    base.set_path("/");
    origin(base.as_str())?;
    Ok(url)
}

// Keep issuer rules in sync with the internal domain crate. Discovery endpoints
// are ordinary URLs and need not have the canonical spelling of an issuer.
fn checked_issuer(value: &str) -> anyhow::Result<Url> {
    let url = checked_url(value)?;
    let canonical_host = match url.host() {
        Some(url::Host::Ipv6(ip)) => !matches!(
            ip.segments(),
            [0, 0, 0, 0, 0, 0xffff, _, _] | [0, 0, 0, 0, 0, 0, 1..=0xffff, _]
        ),
        Some(url::Host::Domain(host)) => host.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        }),
        Some(url::Host::Ipv4(_)) => true,
        None => false,
    };
    ensure!(
        canonical_host
            && (url.scheme() == "https" || matches!(url.host_str(), Some("127.0.0.1" | "[::1]")))
            && value.len() <= 2048
            && value == url.as_str().trim_end_matches('/'),
        "expected a canonical OIDC issuer URL"
    );
    Ok(url)
}

async fn fetch<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> anyhow::Result<T> {
    let mut response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("identity provider is unavailable"))?;
    ensure!(
        response.status().is_success(),
        "identity provider rejected the request ({})",
        response.status()
    );
    let mut body = Vec::new();
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("identity provider response interrupted"))?
    {
        ensure!(
            body.len() + bytes.len() <= 128 * 1024,
            "identity provider response exceeds size limit"
        );
        body.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&body).map_err(|_| anyhow::anyhow!("invalid identity provider response"))
}

pub async fn login(settings: Login) -> anyhow::Result<()> {
    let endpoint = settings
        .endpoint
        .as_deref()
        .map(origin)
        .transpose()?
        .map(|url| url.to_string());
    let issuer = checked_issuer(&settings.issuer)?;
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("spitzli-cli/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none());
    if let Some(path) = settings.ca_file {
        builder = builder.add_root_certificate(reqwest::Certificate::from_pem(&fs::read(path)?)?);
    }
    let client = builder.build()?;
    let metadata: Discovery = fetch(client.get(format!(
        "{}/.well-known/openid-configuration",
        issuer.as_str().trim_end_matches('/')
    )))
    .await?;
    ensure!(
        metadata.issuer == settings.issuer,
        "identity issuer mismatch"
    );
    let mut authorization = checked_url(&metadata.authorization_endpoint)?;
    let token_endpoint = checked_url(&metadata.token_endpoint)?;
    let userinfo_endpoint = checked_url(&metadata.userinfo_endpoint)?;
    ensure!(
        authorization.origin() == issuer.origin()
            && token_endpoint.origin() == issuer.origin()
            && userinfo_endpoint.origin() == issuer.origin(),
        "identity provider endpoints must use the configured issuer's origin"
    );

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", settings.port)).await?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let state = random_string()?;
    let verifier = random_string()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    authorization.query_pairs_mut().extend_pairs([
        ("response_type", "code"),
        ("client_id", &settings.client_id),
        ("redirect_uri", &redirect),
        ("scope", &settings.scope),
        ("state", &state),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("prompt", "select_account"),
    ]);
    if let Some(resource) = &settings.resource {
        authorization
            .query_pairs_mut()
            .append_pair("resource", resource);
    }
    if let Some(account) = &settings.login_hint {
        authorization
            .query_pairs_mut()
            .append_pair("login_hint", account);
    }
    let mut callback = CallbackFlow::new(state, settings.open_guide);
    let router = callback.router.clone();
    let (shutdown, shutdown_rx) = oneshot::channel();
    let server = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await
    });
    output::login_prompt(&authorization, settings.no_browser, settings.format);
    if !settings.no_browser {
        #[cfg(target_os = "macos")]
        let mut browser = std::process::Command::new("/usr/bin/open");
        #[cfg(windows)]
        let mut browser = std::process::Command::new(windows::system_tool("rundll32.exe")?);
        #[cfg(windows)]
        browser.arg("url.dll,FileProtocolHandler");
        #[cfg(all(unix, not(target_os = "macos")))]
        let mut browser = std::process::Command::new("xdg-open");
        let _ = browser
            .arg(authorization.as_str())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    let code = tokio::time::timeout(Duration::from_secs(180), callback.codes.recv()).await;
    let has_callback = matches!(code, Ok(Some(_)));
    let result = async {
        let code = code
            .context("browser sign-in timed out")?
            .flatten()
            .context("browser sign-in denied")?;
        let mut form = vec![
            ("grant_type", "authorization_code"),
            ("client_id", &settings.client_id),
            ("redirect_uri", &redirect),
            ("code", &code),
            ("code_verifier", &verifier),
        ];
        if let Some(resource) = &settings.resource {
            form.push(("resource", resource));
        }
        let token: Token = fetch(client.post(token_endpoint).form(&form)).await?;
        ensure!(
            token.token_type.eq_ignore_ascii_case("bearer") && token.expires_in > 0,
            "identity provider did not return an expiring bearer credential"
        );
        Client::bearer(&token.access_token)?;
        let info: UserInfo = fetch(
            client
                .get(userinfo_endpoint)
                .bearer_auth(&token.access_token),
        )
        .await?;
        ensure!(
            valid_identity_value(&info.sub),
            "identity provider returned an invalid account identifier"
        );
        let email = info
            .email
            .filter(|email| info.email_verified && valid_identity_value(email));
        let identity =
            serde_json::to_vec(&(issuer.as_str(), &settings.client_id, &endpoint, &info.sub))?;
        let id = format!("{:x}", Sha256::digest(identity));
        let mut session = Session {
            endpoint,
            access_token: token.access_token,
            expires_at: now()?.saturating_add(token.expires_in),
            issuer: settings.issuer,
            subject: info.sub,
            client_id: settings.client_id,
            email,
            selection: Selection::default(),
        };
        let label = session.label().to_owned();
        update(&settings.path, |store| {
            if let Some(previous) = store.accounts.get(&id) {
                session.selection = previous.selection.clone();
            }
            store.active = Some(id.clone());
            store.accounts.insert(id, session);
            Ok(())
        })?;
        Ok::<String, anyhow::Error>(label)
    }
    .await;
    if has_callback {
        callback.finish(result.is_ok()).await;
    }
    let _ = shutdown.send(());
    let mut server = server;
    if tokio::time::timeout(Duration::from_secs(2), &mut server)
        .await
        .is_err()
    {
        server.abort();
    }
    let label = result?;
    output::sign_in_done(&label, settings.format);
    Ok(())
}

fn valid_identity_value(value: &str) -> bool {
    (1..=512).contains(&value.len()) && !value.chars().any(char::is_control)
}

#[cfg(test)]
mod endpoint_tests {
    use super::*;

    #[test]
    fn canonical_issuers() {
        let cases: Vec<(String, bool)> =
            serde_json::from_str(include_str!("../../../tests/customer-issuers.json")).unwrap();
        for (issuer, accepted) in cases {
            assert_eq!(checked_issuer(&issuer).is_ok(), accepted, "{issuer}");
        }
    }

    #[test]
    fn endpointless_hosted_profiles_get_the_default_and_custom_bindings_stay_explicit() {
        let mut session = Session {
            endpoint: None,
            access_token: "fixture".into(),
            expires_at: 0,
            issuer: format!("{HOSTED_ISSUER}/"),
            subject: "fixture".into(),
            client_id: HOSTED_CLIENT.into(),
            email: None,
            selection: Selection::default(),
        };
        assert_eq!(session.effective_endpoint(), Some(HOSTED_ENDPOINT));
        session.endpoint = Some("https://staging.example.test/".into());
        assert_eq!(
            session.effective_endpoint(),
            Some("https://staging.example.test/")
        );
        session.endpoint = None;
        session.client_id = "another-client".into();
        assert_eq!(session.effective_endpoint(), None);
        session.client_id = HOSTED_CLIENT.into();
        session.issuer = "https://self-hosted.example.test/".into();
        assert_eq!(session.effective_endpoint(), None);
    }
}
