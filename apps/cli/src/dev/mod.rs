//! Local developer tools are dispatched before account and endpoint resolution.
mod kit;
mod sandbox;
use super::Format;
use anyhow::{Context, Result, ensure};
use clap::{Args, Subcommand, ValueEnum};
use serde_json::json;
use std::{
    env,
    net::TcpListener,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Subcommand)]
pub enum Commands {
    /// Manage a local provider sandbox without signing in.
    #[command(subcommand)]
    Sandbox(sandbox::Command),
    /// Create, develop and verify plugins.
    #[command(subcommand)]
    Plugin(Plugin),
    /// Launch the SvelteKit workbench or edit a typed SDK example.
    #[command(subcommand)]
    Ui(Ui),
    /// Generate clients and synchronize the bundled SDK version.
    #[command(subcommand)]
    Sdk(Sdk),
    /// Check local tools and ports without contacting a remote service.
    Doctor {
        #[arg(long, default_value_t = 4401)]
        port: u16,
        #[arg(long, default_value_t = 5173)]
        ui_port: u16,
    },
}

#[derive(ValueEnum, Clone, Copy)]
pub enum Kind {
    Ui,
    Extension,
}

#[derive(Subcommand)]
pub enum Plugin {
    /// Scaffold a standalone SvelteKit page or a Rust project-read extension.
    Create {
        path: PathBuf,
        #[arg(long, value_enum, default_value = "ui")]
        kind: Kind,
        /// Namespace for a Rust extension, e.g. acme.orders.v1.
        #[arg(long)]
        namespace: Option<String>,
        /// Use a trusted local Rust template rather than fetching the pinned revision.
        #[arg(long)]
        template: Option<PathBuf>,
    },
    /// Develop the current page with live updates or run a native VM provider.
    Dev(Launch),
    /// Run type checks and the project's tests.
    Test,
    /// Check the plugin contract and release artifacts.
    Validate,
    /// Build and verify an installable release.
    Build,
}

#[derive(Subcommand)]
pub enum Ui {
    /// Start SvelteKit with the local sandbox.
    Dev(Launch),
    /// Create or reopen an editable Svelte example and a matching Connect fixture.
    Lab {
        id: String,
        #[command(flatten)]
        options: Launch,
    },
}
#[derive(Subcommand)]
pub enum Sdk {
    /// Regenerate existing SDKs or refresh a Rust extension descriptor.
    Generate {
        #[arg(long)]
        watch: bool,
    },
    /// Synchronize dependencies with the SDK snapshot shipped in this CLI.
    Update {
        /// Add local development SDK packages to a standalone UI, e.g. hetzner,stripe.
        #[arg(long)]
        plugins: Option<String>,
    },
}

#[derive(Args, Default)]
pub struct Launch {
    /// Serve every available plugin with independent state.
    #[arg(long,conflicts_with_all=["plugins","native","native_source","fixture"])]
    all: bool,
    /// Comma-separated SDK or action IDs in a shared group.
    #[arg(long)]
    plugins: Option<String>,
    /// Use the real Rust Hetzner service with a simulated upstream.
    #[arg(long)]
    native: bool,
    /// Build trusted, local Hetzner Rust sources and rebuild on save.
    #[arg(long)]
    native_source: Option<PathBuf>,
    /// Load a trusted local defineSandbox module.
    #[arg(long,conflicts_with_all=["native","native_source"])]
    fixture: Option<PathBuf>,
    /// Refresh local handlers and SDKs on save.
    #[arg(long)]
    watch: bool,
    /// Serve the SvelteKit lab alongside the sandbox.
    #[arg(long, conflicts_with = "origin")]
    ui: bool,
    #[arg(long)]
    scenario: Option<String>,
    #[arg(long)]
    scope: Option<String>,
    /// Loopback Connect port. Omit for a free port.
    #[arg(long)]
    port: Option<u16>,
    #[arg(long, conflicts_with = "origin")]
    ui_port: Option<u16>,
    /// Allow a separate local Connect-Web frontend.
    #[arg(long)]
    origin: Option<String>,
}

impl Launch {
    fn command(&self, root: &Path) -> Result<Command> {
        let mut cmd = kit::bun(root);
        cmd.arg("tools/plugin-dev.ts");
        for (flag, yes) in [
            ("--all", self.all),
            ("--native", self.native),
            ("--ui", self.ui || self.ui_port.is_some()),
            ("--watch", self.watch),
        ] {
            if yes {
                cmd.arg(flag);
            }
        }
        for (flag, value) in [
            ("--plugins", &self.plugins),
            ("--scope", &self.scope),
            ("--scenario", &self.scenario),
            ("--origin", &self.origin),
        ] {
            if let Some(value) = value {
                cmd.args([flag, value]);
            }
        }
        for (flag, value) in [("--port", self.port), ("--ui-port", self.ui_port)] {
            if let Some(value) = value {
                cmd.arg(flag).arg(value.to_string());
            }
        }
        for (flag, value) in [
            ("--native-source", &self.native_source),
            ("--fixture", &self.fixture),
        ] {
            if let Some(path) = value {
                cmd.arg(flag).arg(
                    path.canonicalize()
                        .with_context(|| format!("Cannot open {}", path.display()))?,
                );
            }
        }
        Ok(cmd)
    }
}

fn ui_project(cwd: &Path) -> bool {
    cwd.join("plugin.json").is_file() && cwd.join("package.json").is_file()
}
fn rust_project(cwd: &Path) -> bool {
    cwd.join("manifest.yml").is_file() && cwd.join("cli/Cargo.toml").is_file()
}
fn ts(root: &Path, action: &str, project: &Path) -> Command {
    let mut cmd = kit::bun(root);
    cmd.args(["tools/cli-project.ts", action]).arg(project);
    cmd
}
fn cargo(root: &Path, dir: &Path, args: &[&str]) -> Result<()> {
    let mut cmd = Command::new("cargo");
    cmd.current_dir(dir)
        .args(args)
        .env("PATH", kit::path(root)?);
    kit::checked(&mut cmd, "Cargo")
}
fn create(
    root: &Path,
    path: &Path,
    kind: Kind,
    namespace: Option<String>,
    template: Option<PathBuf>,
) -> Result<()> {
    let path = std::path::absolute(path)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .context("Choose a directory name")?;
    ensure!(
        !path.try_exists()? && path.parent().is_some_and(Path::is_dir),
        "Choose a new directory in an existing folder"
    );
    ensure!(
        name.len() <= 55
            && name.starts_with(|c: char| c.is_ascii_lowercase())
            && name.split('-').all(|s| !s.is_empty()
                && s.bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())),
        "Use a lowercase name with digits and internal hyphens"
    );
    match kind {
        Kind::Ui => {
            ensure!(
                namespace.is_none() && template.is_none(),
                "Use --kind extension for Rust template options"
            );
            kit::checked(ts(root, "create", &path).arg(name), "SvelteKit scaffold")?;
            kit::install(&path, false)?;
        }
        Kind::Extension => {
            let temp = tempfile::tempdir()?;
            let src = if let Some(source) = template {
                source.canonicalize()?
            } else {
                let target = temp.path().join("template");
                kit::checked(
                    Command::new("git")
                        .args([
                            "clone",
                            "--no-checkout",
                            "https://github.com/cloud-plugin/template.git",
                        ])
                        .arg(&target),
                    "template checkout",
                )?;
                kit::checked(
                    Command::new("git").arg("-C").arg(&target).args([
                        "checkout",
                        "--detach",
                        "7bf0eb0eb3a6408ac9773b45dd5cbc7d68f2d3b2",
                    ]),
                    "pinned template",
                )?;
                target
            };
            let namespace =
                namespace.unwrap_or_else(|| format!("example.{}.v1", name.replace('-', "")));
            cargo(
                root,
                &src,
                &[
                    "run",
                    "--locked",
                    "-p",
                    "cloud-plugin",
                    "--",
                    "new",
                    path.to_str().context("Expected UTF-8 path")?,
                    "--name",
                    &name.replace('-', " "),
                    "--namespace",
                    &namespace,
                    "--version",
                    "0.1.0",
                ],
            )?;
        }
    }
    println!(
        "Created {}\n  cd {}\n  spitzli plugin {}",
        name,
        path.display(),
        if matches!(kind, Kind::Ui) {
            "dev"
        } else {
            "test"
        }
    );
    Ok(())
}
fn plugin(root: &Path, cwd: &Path, op: Plugin) -> Result<()> {
    if let Plugin::Create {
        path,
        kind,
        namespace,
        template,
    } = op
    {
        return create(root, &path, kind, namespace, template);
    }
    if let Plugin::Dev(mut options) = op {
        if rust_project(cwd) {
            ensure!(
                !options.all
                    && options.plugins.is_none()
                    && !options.ui
                    && options.ui_port.is_none()
                    && options.native_source.is_none()
                    && options.fixture.is_none(),
                "The extension selects its own service. Run plugin dev in its root without provider flags."
            );
            cargo(
                root,
                cwd,
                &[
                    "run",
                    "--locked",
                    "-p",
                    "cloud-plugin",
                    "--",
                    "descriptor",
                    "--check",
                ],
            )?;
            options.watch = true;
            let mut cmd = options.command(root)?;
            return Err(cmd
                .env("PATH", kit::path(root)?)
                .arg("--extension-dir")
                .arg(cwd)
                .exec()
                .into());
        }
        options.watch = true;
        let standalone = ui_project(cwd);
        if standalone {
            ensure!(
                options.origin.is_none(),
                "A standalone SvelteKit plugin supplies its own UI origin"
            );
            if !cwd.join("node_modules/vite").exists() {
                kit::install(cwd, cwd.join("bun.lock").is_file())?
            }
            options.ui = true;
        }
        let mut cmd = options.command(root)?;
        if standalone {
            cmd.arg("--project-dir").arg(cwd);
        }
        return Err(cmd.exec().into());
    }
    if rust_project(cwd) {
        cargo(
            root,
            cwd,
            &[
                "run",
                "--locked",
                "-p",
                "cloud-plugin",
                "--",
                "descriptor",
                "--check",
            ],
        )?;
        return match op {
            Plugin::Validate => Ok(()),
            Plugin::Build => cargo(root, cwd, &["build", "--locked", "--release"]),
            _ => cargo(root, cwd, &["test", "--locked"]),
        };
    }
    ensure!(
        ui_project(cwd),
        "Run this in a plugin directory with plugin.json or manifest.yml"
    );
    if !cwd.join("node_modules/vite").exists() {
        kit::install(cwd, cwd.join("bun.lock").is_file())?
    }
    if matches!(op, Plugin::Test | Plugin::Validate) {
        kit::checked(kit::bun(cwd).args(["run", "check"]), "Svelte checks")?;
    }
    if matches!(op, Plugin::Test) {
        return kit::checked(kit::bun(cwd).arg("test"), "Bun tests");
    }
    if matches!(op, Plugin::Build) || !cwd.join("dist/manifest.json").exists() {
        kit::checked(kit::bun(cwd).args(["run", "build"]), "SvelteKit build")?;
    }
    kit::checked(&mut ts(root, "validate", cwd), "UI artifact validation")
}

fn doctor(format: Format, port: u16, ui_port: u16) -> Result<u8> {
    let mut tools = serde_json::Map::new();
    for tool in ["bun", "git", "rustc", "cargo", "buf", "docker"] {
        let version = Command::new(tool)
            .arg("--version")
            .output()
            .ok()
            .filter(|v| v.status.success())
            .map(|v| {
                String::from_utf8_lossy(&v.stdout)
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .to_owned()
            });
        tools.insert(tool.to_owned(), json!(version));
    }
    let ready = tools["bun"].is_string();
    let free = |p| TcpListener::bind(("127.0.0.1", p)).is_ok();
    let info = json!({"ok":ready,"tools":tools,"sandboxPort":port,"sandboxPortFree":free(port),
        "uiPort":ui_port,"uiPortFree":free(ui_port),"runtime":kit::digest()});
    if matches!(format, Format::Json) {
        println!("{info}")
    } else {
        for (name, version) in tools {
            println!("{name:<12} {}", version.as_str().unwrap_or("not on PATH"));
        }
        for (field, p) in [("sandboxPortFree", port), ("uiPortFree", ui_port)] {
            println!(
                "127.0.0.1:{p} {}",
                if info[field] == true {
                    "available"
                } else {
                    "busy (omit the flag for a free port)"
                }
            );
        }
        println!(
            "The portable kit requires Bun 1.4.3. Buf ships with the installed kit. Rust and Docker are optional for UI work."
        );
    }
    Ok(u8::from(!ready))
}
pub fn run(action: Commands, format: Format) -> Result<u8> {
    let cwd = env::current_dir()?;
    match action {
        Commands::Doctor { port, ui_port } => return doctor(format, port, ui_port),
        Commands::Sandbox(command) => return sandbox::run(command, format),
        Commands::Plugin(op) => plugin(&kit::runtime()?, &cwd, op)?,
        Commands::Ui(op) => {
            let (mut options, lab) = match op {
                Ui::Dev(o) => (o, None),
                Ui::Lab { id, options } => (options, Some(id)),
            };
            options.ui = true;
            let root = kit::runtime()?;
            let mut cmd = options.command(&root)?;
            if let Some(id) = lab {
                cmd.arg("--lab").arg(id);
            }
            return Err(cmd.exec().into());
        }
        Commands::Sdk(op) => {
            let root = kit::runtime()?;
            match op {
                Sdk::Generate { watch } => {
                    let local = cwd.join("buf.yaml").is_file()
                        && !cwd.join("tools/plugin-dev.ts").is_file();
                    let mut cmd = ts(
                        &root,
                        if local { "project-sdk" } else { "generate" },
                        if local { &cwd } else { &root },
                    );
                    cmd.env("PATH", kit::path(&root)?);
                    if watch {
                        return Err(cmd.arg("watch").exec().into());
                    }
                    kit::checked(&mut cmd, "SDK generation")?;
                }
                Sdk::Update { plugins } => {
                    if ui_project(&cwd) {
                        let mut cmd = ts(&root, "update", &cwd);
                        if let Some(ids) = plugins {
                            cmd.arg(ids);
                        }
                        kit::checked(&mut cmd, "Local UI SDK update")?;
                        kit::install(&cwd, false)?;
                    } else {
                        ensure!(
                            plugins.is_none(),
                            "Use --plugins in a standalone SvelteKit plugin"
                        );
                        kit::install(&root, true)?;
                        kit::checked(&mut ts(&root, "generate", &root), "SDK refresh")?;
                    }
                    println!("SDKs synchronized from {}", root.display());
                }
            }
        }
    }
    Ok(0)
}
