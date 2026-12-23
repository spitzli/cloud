use super::{Format, Launch, kit};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    os::unix::{
        fs::{FileTypeExt, OpenOptionsExt},
        net::UnixStream,
        process::CommandExt,
    },
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Start a private local sandbox in the background.
    Start(Launch),
    /// Show the running instance and its local endpoints.
    Status {
        #[arg(long)]
        plugin: Option<String>,
    },
    /// Discard fixture changes, optionally for one plugin group.
    Reset {
        #[arg(long)]
        plugin: Option<String>,
        #[arg(long)]
        scenario: Option<String>,
    },
    /// Stop the CLI-managed instance.
    Stop,
}
fn request(mut socket: UnixStream, body: &Value) -> Result<Value> {
    socket.set_read_timeout(Some(Duration::from_secs(if body["action"] == "reset" {
        330
    } else {
        5
    })))?;
    let encoded = serde_json::to_vec(body)?;
    ensure!(encoded.len() < 4096, "Control request too large");
    socket.write_all(&encoded)?;
    socket.write_all(b"\n")?;
    let mut line = String::new();
    BufReader::new(socket.take(65536)).read_line(&mut line)?;
    let data: Value = serde_json::from_str(&line).context("Invalid response from local sandbox")?;
    ensure!(
        data["ok"] == true,
        "{}",
        data["error"].as_str().unwrap_or("Sandbox command failed")
    );
    ensure!(
        data["version"] == 1,
        "Unsupported sandbox control protocol. Stop the older sandbox first."
    );
    Ok(data)
}
fn connect(path: &Path) -> Result<Option<UnixStream>> {
    match UnixStream::connect(path) {
        Ok(socket) => Ok(Some(socket)),
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(err.into()),
    }
}
fn show(value: Value, format: Format) {
    if matches!(format, Format::Json) {
        println!("{value}");
        return;
    }
    if value["running"] == false {
        println!("Sandbox stopped");
        return;
    }
    for (key, label) in [
        ("origin", "Workbench"),
        ("connect", "Connect"),
        ("ui", "UI"),
        ("grpc", "gRPC"),
        ("mode", "Mode"),
        ("plugin", "Plugin"),
        ("scenario", "Scenario"),
    ] {
        if let Some(v) = value[key].as_str() {
            println!("{label:<12} {}", crate::output::clean(v))
        }
    }
}
pub fn run(action: Command, format: Format) -> Result<u8> {
    let dir = kit::home()?;
    let path = dir.join("control.sock");
    ensure!(
        path.as_os_str().len() <= 103,
        "Set SPITZLI_DEV_HOME to a shorter private path"
    );
    let lock = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .mode(0o600)
        .open(dir.join("control.lock"))?;
    lock.try_lock()
        .context("Another sandbox command is in progress")?;
    let socket = connect(&path)?;
    let stopped = json!({"ok":true,"running":false});
    if let Command::Start(args) = action {
        ensure!(
            socket.is_none(),
            "Sandbox already running. Use spitzli sandbox status or stop"
        );
        if let Ok(meta) = fs::symlink_metadata(&path) {
            ensure!(meta.file_type().is_socket(), "Unexpected control file");
            fs::remove_file(&path)?;
        }
        let root = kit::runtime()?;
        let mut cmd = args.command(&root)?;
        let log = dir.join("sandbox.log");
        let out = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&log)?;
        let mut child = cmd
            .env("SPITZLI_DEV_SOCKET", &path)
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(out.try_clone()?)
            .stderr(out)
            .spawn()
            .context("Cannot start Bun")?;
        let ready = (|| -> Result<Value> {
            let start = Instant::now();
            loop {
                if let Some(status) = child.try_wait()? {
                    bail!("Sandbox exited ({status}). See {}", log.display())
                }
                if let Some(stream) = connect(&path)? {
                    let info = request(stream, &json!({"action":"status"}))?;
                    ensure!(
                        info["pid"] == child.id(),
                        "Local sandbox ownership changed during startup"
                    );
                    ensure!(info["origin"].is_string(), "Missing sandbox address");
                    return Ok(info);
                }
                if start.elapsed()
                    > Duration::from_secs(if args.native || args.native_source.is_some() {
                        350
                    } else {
                        90
                    })
                {
                    bail!("Sandbox startup timed out. See {}", log.display())
                }
                std::thread::sleep(Duration::from_millis(80));
            }
        })();
        if ready.is_err() && child.try_wait()?.is_none() {
            // The dev server closes its own Vite and native process groups on TERM.
            let pid = rustix::process::Pid::from_child(&child);
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
            let until = Instant::now() + Duration::from_secs(3);
            while Instant::now() < until && child.try_wait()?.is_none() {
                std::thread::sleep(Duration::from_millis(50));
            }
            if child.try_wait()?.is_none() {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
        show(ready?, format);
        return Ok(0);
    }
    let Some(socket) = socket else {
        ensure!(
            !matches!(action, Command::Reset { .. }),
            "Start the sandbox first"
        );
        show(stopped, format);
        return Ok(0);
    };
    let (op, plugin, scenario) = match action {
        Command::Status { plugin } => ("status", plugin, None),
        Command::Reset { plugin, scenario } => ("reset", plugin, scenario),
        Command::Stop => ("stop", None, None),
        Command::Start(_) => unreachable!(),
    };
    let mut body = json!({"action":op});
    if let Some(id) = plugin {
        body["plugin"] = id.into()
    }
    if let Some(name) = scenario {
        body["scenario"] = name.into()
    }
    let info = request(socket, &body)?;
    if op == "stop" {
        let start = Instant::now();
        while path.exists() && connect(&path)?.is_some() {
            ensure!(
                start.elapsed() < Duration::from_secs(8),
                "Sandbox is still stopping"
            );
            std::thread::sleep(Duration::from_millis(60));
        }
        show(stopped, format);
    } else {
        show(info, format)
    }
    Ok(0)
}
