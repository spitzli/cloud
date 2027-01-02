use std::path::{Path, PathBuf};

use anyhow::{Context as _, ensure};
use clap::{Args, Subcommand};
use reqwest::{Client, RequestBuilder, Response};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

use crate::{Format, output};

const MAX_FILE: u64 = 64 * 1024 * 1024;

#[derive(Args)]
pub struct Area {
    #[arg(long, value_parser = crate::resource_id)]
    workspace: String,
    #[arg(long, value_parser = crate::resource_id)]
    area: String,
}

#[derive(Subcommand)]
pub enum Command {
    /// List one page of file metadata.
    List {
        #[command(flatten)]
        area: Area,
        #[arg(long,value_parser=file_id)]
        after: Option<String>,
        #[arg(long, value_parser = clap::value_parser!(u32).range(1..=50))]
        page_size: Option<u32>,
    },
    /// Get file metadata.
    Get {
        #[command(flatten)]
        area: Area,
        #[arg(value_parser=file_id)]
        file: String,
    },
    /// Upload a local regular file (1 byte to 64 MiB).
    Upload {
        #[command(flatten)]
        area: Area,
        path: PathBuf,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        idempotency_key: String,
    },
    /// Download and verify a file into a new local path.
    Download {
        #[command(flatten)]
        area: Area,
        #[arg(value_parser=file_id)]
        file: String,
        destination: PathBuf,
    },
    /// Delete a file and schedule provider cleanup.
    Delete {
        #[command(flatten)]
        area: Area,
        #[arg(value_parser=file_id)]
        file: String,
    },
}

fn file_id(value: &str) -> Result<String, &'static str> {
    if value.len() == 32
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(value.into())
    } else {
        Err("expected a 32-character lowercase hexadecimal file ID")
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    id: String,
    name: String,
    size_bytes: String,
    sha256: String,
}
impl output::Human for Metadata {}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    items: Vec<Metadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}
impl output::Human for Page {}

#[derive(Serialize)]
struct Deletion {
    id: String,
    accepted: bool,
}
impl output::Human for Deletion {}

async fn send(request: RequestBuilder) -> anyhow::Result<Response> {
    let response = request
        .send()
        .await
        .context("could not reach the storage API")?;
    let status = response.status();
    if !status.is_success() {
        let id = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("unknown");
        anyhow::bail!(
            "storage API returned HTTP {} (request ID {})",
            status.as_u16(),
            output::clean(id)
        );
    }
    Ok(response)
}

async fn json<T: DeserializeOwned>(request: RequestBuilder) -> anyhow::Result<T> {
    let mut response = send(request).await?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 256 * 1024,
            "storage metadata exceeds size limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).context("invalid storage metadata")
}

impl Command {
    pub async fn run(
        self,
        endpoint: &str,
        token: &str,
        ca: Option<&[u8]>,
        format: Format,
    ) -> anyhow::Result<()> {
        let origin = spitzli_cloud_sdk::origin(endpoint)?;
        spitzli_cloud_sdk::Client::bearer(token)?;
        let mut builder = Client::builder()
            .connect_timeout(spitzli_cloud_sdk::CONNECT_TIMEOUT)
            .user_agent(concat!("spitzli-cli/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none());
        if let Some(pem) = ca {
            ensure!(origin.scheme() == "https", "--ca-file requires HTTPS");
            builder = builder.add_root_certificate(reqwest::Certificate::from_pem(pem)?);
        }
        let client = builder.build()?;
        crate::protocol::check(&client, endpoint).await?;
        let area = match &self {
            Self::List { area, .. }
            | Self::Get { area, .. }
            | Self::Upload { area, .. }
            | Self::Download { area, .. }
            | Self::Delete { area, .. } => area,
        };
        let url = origin.join(&format!(
            "/v1/account/workspaces/{}/file-areas/{}/files",
            area.workspace, area.area
        ))?;
        let get = |url: &str| client.get(url).bearer_auth(token);
        match self {
            Self::List {
                after, page_size, ..
            } => {
                let mut url = url;
                if let Some(cursor) = after {
                    url.query_pairs_mut().append_pair("after", &cursor);
                }
                if let Some(size) = page_size {
                    url.query_pairs_mut()
                        .append_pair("pageSize", &size.to_string());
                }
                output::print(format, &json::<Page>(get(url.as_str())).await?)
            }
            Self::Get { file, .. } => output::print(
                format,
                &json::<Metadata>(get(&format!("{url}/{file}"))).await?,
            ),
            Self::Upload {
                path,
                name,
                idempotency_key,
                ..
            } => {
                ensure!(
                    (1..=128).contains(&idempotency_key.len())
                        && idempotency_key.bytes().all(|b| b.is_ascii_graphic()),
                    "invalid idempotency key"
                );
                let name = name
                    .as_deref()
                    .or_else(|| path.file_name()?.to_str())
                    .context("set --name to a UTF-8 file name")?;
                ensure!(
                    (1..=255).contains(&name.len())
                        && name.trim() == name
                        && !matches!(name, "." | "..")
                        && !name
                            .chars()
                            .any(|c| c.is_control() || matches!(c, '/' | '\\')),
                    "invalid file name"
                );
                let (body, size, sha) = upload_body(&path).await?;
                let encoded = url::form_urlencoded::byte_serialize(name.as_bytes())
                    .collect::<String>()
                    .replace('+', "%20");
                let request = client
                    .post(url)
                    .bearer_auth(token)
                    .header("content-type", "application/octet-stream")
                    .header("content-length", size)
                    .header("idempotency-key", idempotency_key)
                    .header("x-spitzli-file-name", encoded)
                    .header("x-spitzli-file-size", size)
                    .header("x-spitzli-content-sha256", &sha)
                    .body(body);
                let result = json::<Metadata>(request).await?;
                ensure!(
                    result.sha256 == sha
                        && result.size_bytes == size.to_string()
                        && result.name == name
                        && file_id(&result.id).is_ok(),
                    "unexpected upload receipt"
                );
                output::print(format, &result)
            }
            Self::Download {
                file, destination, ..
            } => {
                let object = format!("{url}/{file}");
                let metadata = json::<Metadata>(get(&object)).await?;
                ensure!(metadata.id == file, "unexpected download file ID");
                download(&destination, &metadata, get(&format!("{object}/content"))).await?;
                output::print(format, &metadata)
            }
            Self::Delete { file, .. } => {
                send(client.delete(format!("{url}/{file}")).bearer_auth(token)).await?;
                output::print(
                    format,
                    &Deletion {
                        id: file,
                        accepted: true,
                    },
                )
            }
        }
    }
}

async fn upload_body(path: &Path) -> anyhow::Result<(File, u64, String)> {
    // A FIFO can block open indefinitely before its metadata can be checked.
    let mut options = tokio::fs::OpenOptions::new();
    #[cfg(unix)]
    options.custom_flags(rustix::fs::OFlags::NONBLOCK.bits() as i32);
    let mut source = options.read(true).open(path).await?;
    let metadata = source.metadata().await?;
    ensure!(
        metadata.is_file() && (1..=MAX_FILE).contains(&metadata.len()),
        "expected a regular file of 1 byte to 64 MiB"
    );
    // Stage once so concurrent edits cannot change the body after the digest is sent.
    let mut staged = File::from_std(tempfile::tempfile()?);
    let mut sha = Sha256::new();
    let mut total = 0;
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = source.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ensure!(
            total <= metadata.len(),
            "upload source changed while reading"
        );
        sha.update(&buf[..n]);
        staged.write_all(&buf[..n]).await?;
    }
    ensure!(
        total == metadata.len(),
        "upload source changed while reading"
    );
    staged.rewind().await?;
    Ok((staged, total, format!("{:x}", sha.finalize())))
}

async fn download(path: &Path, metadata: &Metadata, request: RequestBuilder) -> anyhow::Result<()> {
    let size: u64 = metadata.size_bytes.parse()?;
    ensure!(
        (1..=MAX_FILE).contains(&size)
            && metadata.sha256.len() == 64
            && metadata
                .sha256
                .bytes()
                .all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')),
        "invalid download metadata"
    );
    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temp = tempfile::NamedTempFile::new_in(parent)?;
    let (writer, temp) = temp.into_parts();
    let mut writer = File::from_std(writer);
    let mut response = send(request).await?;
    let mut sha = Sha256::new();
    let mut total = 0;
    while let Some(chunk) = response.chunk().await? {
        total += chunk.len() as u64;
        ensure!(total <= size, "download exceeds declared size");
        sha.update(&chunk);
        writer.write_all(&chunk).await?;
    }
    ensure!(
        total == size && format!("{:x}", sha.finalize()) == metadata.sha256,
        "download integrity check failed"
    );
    writer.flush().await?;
    drop(writer);
    temp.persist_noclobber(path)
        .context("could not publish verified file at destination")?;
    Ok(())
}
