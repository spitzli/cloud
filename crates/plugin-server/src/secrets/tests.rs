use std::{fs, os::unix::fs::symlink};

use rustix::fs::{CWD, mkfifoat};
use tempfile::tempdir;
use tonic::{Code, Response, service::interceptor::InterceptedService};
use wire::plugin_events::{
    DeliverEventRequest, DeliveryReceipt,
    event_consumer_client::EventConsumerClient,
    event_consumer_server::{EventConsumer, EventConsumerServer},
};

use super::*;
use crate::PluginServer;

#[tokio::test]
async fn read_is_confined_to_allowlisted_regular_files_in_pinned_directory() -> anyhow::Result<()> {
    let root = tempdir()?;
    let directory = root.path().join("mount");
    fs::create_dir(&directory)?;
    fs::write(directory.join("key"), b"original\n")?;
    fs::write(directory.join("unlisted"), b"other")?;
    symlink(directory.join("unlisted"), directory.join("link"))?;
    mkfifoat(CWD, directory.join("fifo"), Mode::RUSR | Mode::WUSR)?;
    fs::create_dir(directory.join("subdir"))?;
    let binding =
        InstallationSecrets::mount(&directory, ["key", "link", "fifo", "subdir", "missing"])?;
    for name in [
        "link",
        "fifo",
        "subdir",
        "missing",
        "unlisted",
        "../key",
        "/etc/passwd",
    ] {
        assert_eq!(
            binding.read(name).await.unwrap_err().to_string(),
            "plugin secret unavailable"
        );
    }
    fs::rename(&directory, root.path().join("old"))?;
    fs::create_dir(&directory)?;
    fs::write(directory.join("key"), b"new installation")?;
    let value = binding.read("key").await?;
    assert_eq!(value.expose(), b"original\n");
    assert_eq!(format!("{value:?}"), "SecretBytes([redacted])");
    assert_eq!(format!("{binding:?}"), "InstallationSecrets([redacted])");
    Ok(())
}

#[tokio::test]
async fn rejects_invalid_bindings_and_enforces_byte_limits() -> anyhow::Result<()> {
    let directory = tempdir()?;
    for name in ["", "..", "dir/key", "/tmp/file", "key\0"] {
        assert!(InstallationSecrets::mount(directory.path(), [name]).is_err());
    }
    assert!(InstallationSecrets::mount(directory.path(), ["dup", "dup"]).is_err());
    let binding = InstallationSecrets::mount(directory.path(), ["key"])?;
    let path = directory.path().join("key");
    for length in [0, MAX_SECRET_BYTES, MAX_SECRET_BYTES + 1] {
        fs::write(&path, vec![0x80; length])?;
        assert_eq!(
            binding.read("key").await.is_ok(),
            length == MAX_SECRET_BYTES
        );
    }
    Ok(())
}

struct Consumer;

#[tonic::async_trait]
impl EventConsumer for Consumer {
    async fn deliver(
        &self,
        request: Request<DeliverEventRequest>,
    ) -> Result<Response<DeliveryReceipt>, Status> {
        assert!(!request.metadata().contains_key("authorization"));
        let binding = request.extensions().get::<InstallationSecrets>().unwrap();
        let credential = binding
            .read("provider-key")
            .await
            .map_err(|_| Status::unavailable("unavailable"))?;
        // Simulates a downstream credential check without returning the credential.
        if credential.expose() != b"current" {
            return Err(Status::failed_precondition("credential expired"));
        }
        Ok(Response::new(DeliveryReceipt::default()))
    }
}

#[tokio::test]
async fn authenticated_rpc_observes_rotation_and_removal_without_restarting() -> anyhow::Result<()>
{
    let directory = tempdir()?;
    let path = directory.path().join("provider-key");
    fs::write(&path, b"expired")?;
    let binding = InstallationSecrets::mount(directory.path(), ["provider-key"])?;
    let service = InterceptedService::new(EventConsumerServer::new(Consumer), binding);
    let token = "local-test-credential-exactly-32-bytes";
    let host = PluginServer::bind("127.0.0.1:0".parse()?, token).await?;
    let address = host.listener.local_addr()?;
    let (stop, done) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(host.add_service(service).serve(async {
        let _ = done.await;
    }));
    let mut client = EventConsumerClient::connect(format!("http://{address}")).await?;
    let err = client
        .deliver(DeliverEventRequest::default())
        .await
        .unwrap_err();
    assert_eq!(err.code(), Code::Unauthenticated);
    let authenticated = || {
        let mut request = Request::new(DeliverEventRequest::default());
        request
            .metadata_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        request
    };
    assert_eq!(
        client.deliver(authenticated()).await.unwrap_err().code(),
        Code::FailedPrecondition
    );
    let replacement = directory.path().join("replacement");
    fs::write(&replacement, b"current")?;
    fs::rename(replacement, &path)?;
    client.deliver(authenticated()).await?;
    fs::remove_file(path)?;
    assert_eq!(
        client.deliver(authenticated()).await.unwrap_err().code(),
        Code::Unavailable
    );
    drop(client);
    let _ = stop.send(());
    task.await??;
    Ok(())
}
