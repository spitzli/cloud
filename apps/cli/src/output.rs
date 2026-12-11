use std::io::{self, IsTerminal as _, Write as _};

use crossterm::style::{Color, Stylize as _};
use serde::Serialize;

use crate::{Format, auth, v1};

pub trait Human: Serialize {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        serde_json::to_writer_pretty(&mut out.writer, self)?;
        writeln!(out.writer)?;
        Ok(())
    }
}

pub struct Console<'a> {
    writer: &'a mut dyn io::Write,
    color: bool,
}

impl Console<'_> {
    fn title(&mut self, value: &str) -> io::Result<()> {
        writeln!(self.writer, "{}", paint(value, Color::Cyan, self.color))
    }

    fn detail(&mut self, name: &str, value: impl AsRef<str>) -> io::Result<()> {
        writeln!(self.writer, "  {:<18} {}", name, clean(value.as_ref()))
    }

    fn line(&mut self, value: &str) -> io::Result<()> {
        writeln!(self.writer, "{}", clean(value))
    }

    fn table<const N: usize>(
        &mut self,
        header: [&str; N],
        rows: Vec<[String; N]>,
    ) -> io::Result<()> {
        let rows: Vec<[String; N]> = rows.into_iter().map(|row| row.map(|v| clean(&v))).collect();
        let width = |s: &str| ratatui::text::Span::raw(s).width();
        let widths = std::array::from_fn::<_, N, _>(|index| {
            rows.iter()
                .map(|row| width(&row[index]))
                .max()
                .unwrap_or(0)
                .max(width(header[index]))
        });
        let mut line = |values: [&str; N], heading: bool| -> io::Result<()> {
            for (index, value) in values.into_iter().enumerate() {
                if heading {
                    write!(self.writer, "{}", paint(value, Color::Cyan, self.color))?;
                } else {
                    write!(self.writer, "{value}")?;
                }
                if index + 1 < N {
                    write!(
                        self.writer,
                        "{:pad$}",
                        "",
                        pad = widths[index] - width(value) + 2
                    )?;
                }
            }
            writeln!(self.writer)
        };
        line(header, true)?;
        for row in &rows {
            line(std::array::from_fn(|index| row[index].as_str()), false)?;
        }
        Ok(())
    }
}

fn color(terminal: bool) -> bool {
    terminal
        && std::env::var_os("NO_COLOR").is_none()
        && std::env::var_os("TERM").as_deref() != Some(std::ffi::OsStr::new("dumb"))
}

fn paint(value: &str, tint: Color, enabled: bool) -> String {
    if enabled {
        value.with(tint).bold().to_string()
    } else {
        value.to_owned()
    }
}

pub fn clean(value: &str) -> String {
    value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect()
}

pub fn print(format: Format, value: &impl Human) -> anyhow::Result<()> {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    match format {
        Format::Text => value.human(&mut Console {
            writer: &mut out,
            color: color(stdout.is_terminal()),
        })?,
        Format::Json => {
            serde_json::to_writer(&mut out, value)?;
            writeln!(out)?;
        }
    }
    out.flush()?;
    Ok(())
}

pub fn login_prompt(url: &url::Url, no_browser: bool, format: Format) {
    let styled = matches!(format, Format::Text) && color(io::stderr().is_terminal());
    if styled {
        eprintln!("{}", paint("Spitzli Cloud  /  Sign in", Color::Cyan, true));
    }
    eprintln!(
        "{}\n{url}",
        if no_browser {
            "Open this URL in your browser to sign in:"
        } else {
            "Complete sign-in in your browser. If it did not open, use this URL:"
        }
    );
}

pub fn sign_in_done(account: &str, format: Format) {
    notice(format, Color::Green, "Signed in as", account);
}

pub fn notice(format: Format, tint: Color, heading: &str, value: &str) {
    let styled = matches!(format, Format::Text) && color(io::stderr().is_terminal());
    eprintln!("{} {}", paint(heading, tint, styled), clean(value));
}

pub fn error(message: &str) {
    let styled = color(io::stderr().is_terminal());
    eprintln!(
        "{} {}",
        paint("spitzli:", Color::Red, styled),
        clean(message)
    );
}

fn value_or_dash(value: Option<&str>) -> &str {
    value.filter(|value| !value.is_empty()).unwrap_or("—")
}

impl Human for Vec<auth::Account> {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        if self.is_empty() {
            out.title("No saved accounts")?;
            out.line("Run spitzli login to sign in.")?;
            return Ok(());
        }
        out.title("Saved accounts")?;
        out.table(
            ["ACTIVE", "ACCOUNT", "SESSION"],
            self.iter()
                .map(|account| {
                    [
                        if account.active {
                            "*".into()
                        } else {
                            String::new()
                        },
                        account.account.clone(),
                        if account.expired {
                            "Expired".into()
                        } else if account.endpoint.is_none() {
                            "Signed in · No API endpoint".into()
                        } else {
                            "Ready".into()
                        },
                    ]
                })
                .collect(),
        )?;
        if self.len() > 1 {
            out.line("")?;
            out.line("Switch with spitzli config set account ACCOUNT.")?;
            for account in self {
                if self
                    .iter()
                    .filter(|other| other.account == account.account)
                    .take(2)
                    .count()
                    > 1
                {
                    out.detail("Account ID", &account.id)?;
                    out.detail("Account", &account.account)?;
                    out.detail("Endpoint", value_or_dash(account.endpoint.as_deref()))?;
                }
            }
        }
        Ok(())
    }
}

impl Human for auth::Selection {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        out.title("Current context")?;
        out.detail("Workspace", value_or_dash(self.workspace.as_deref()))?;
        out.detail("Project", value_or_dash(self.project.as_deref()))?;
        Ok(())
    }
}

fn app_state(state: v1::ResourceState) -> &'static str {
    match state {
        v1::ResourceState::Pending => "Pending",
        v1::ResourceState::Ready => "Ready",
        v1::ResourceState::Deleted => "Deleted",
        v1::ResourceState::Failed => "Failed",
        v1::ResourceState::OutcomeUnknown => "Outcome unknown",
        v1::ResourceState::Unspecified => "Unknown",
    }
}

impl Human for v1::App {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        out.title(&clean(&self.name))?;
        out.detail(
            "App ID",
            value_or_dash(self.id.as_ref().map(|id| id.value.as_str())),
        )?;
        out.detail(
            "Project",
            value_or_dash(self.project.as_ref().map(|id| id.value.as_str())),
        )?;
        out.detail("Status", app_state(self.state()))?;
        out.detail("Image", &self.image)?;
        out.detail("Replicas", self.replicas.to_string())?;
        out.detail("Generation", self.generation.to_string())?;
        out.detail("Observed", self.observed_generation.to_string())?;
        if let Some(http) = &self.http {
            out.detail("HTTP port", http.port.to_string())?;
            out.detail("Readiness path", &http.readiness_path)?;
        }
        Ok(())
    }
}

impl Human for v1::AppPage {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        if self.apps.is_empty() {
            out.line("No apps in this project.")?;
        } else {
            out.table(
                ["APP", "ID", "STATUS", "REPLICAS"],
                self.apps
                    .iter()
                    .map(|app| {
                        [
                            app.name.clone(),
                            value_or_dash(app.id.as_ref().map(|id| id.value.as_str())).into(),
                            app_state(app.state()).into(),
                            app.replicas.to_string(),
                        ]
                    })
                    .collect(),
            )?;
        }
        if let Some(cursor) = &self.next_cursor {
            out.detail("Next cursor", cursor)?;
        }
        Ok(())
    }
}

impl Human for v1::OperationReceipt {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        out.title("Operation submitted")?;
        out.detail(
            "Operation",
            value_or_dash(self.operation.as_ref().map(|id| id.value.as_str())),
        )?;
        out.detail(
            "App ID",
            value_or_dash(self.app.as_ref().map(|id| id.value.as_str())),
        )?;
        Ok(())
    }
}

fn operation_state(state: v1::OperationState) -> (&'static str, Color) {
    match state {
        v1::OperationState::Pending => ("Pending", Color::Yellow),
        v1::OperationState::Running => ("Running", Color::Cyan),
        v1::OperationState::Succeeded => ("Succeeded", Color::Green),
        v1::OperationState::Failed => ("Failed", Color::Red),
        v1::OperationState::OutcomeUnknown => ("Outcome unknown", Color::Yellow),
        v1::OperationState::Unspecified => ("Unknown", Color::Yellow),
    }
}

fn failure(out: &mut Console<'_>, value: Option<&v1::Failure>) -> io::Result<()> {
    if let Some(failure) = value {
        out.detail("Failure", failure.code().as_str_name())?;
        if let Some(field) = &failure.field {
            out.detail("Field", field)?;
        }
    }
    Ok(())
}

impl Human for v1::Operation {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        let (label, _) = operation_state(self.state());
        out.title("Operation status")?;
        if let Some(receipt) = &self.receipt {
            out.detail(
                "Operation",
                value_or_dash(receipt.operation.as_ref().map(|id| id.value.as_str())),
            )?;
            out.detail(
                "App ID",
                value_or_dash(receipt.app.as_ref().map(|id| id.value.as_str())),
            )?;
        }
        out.detail("Status", label)?;
        out.detail("Attempts", self.attempts.to_string())?;
        failure(out, self.failure.as_ref())?;
        Ok(())
    }
}

impl Human for v1::OperationEvent {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        let state = self
            .operation
            .as_ref()
            .map_or(v1::OperationState::Unspecified, v1::Operation::state);
        let (label, tint) = operation_state(state);
        writeln!(
            out.writer,
            "  {:>3}  {}",
            self.cursor,
            paint(label, tint, out.color)
        )?;
        failure(
            out,
            self.operation.as_ref().and_then(|op| op.failure.as_ref()),
        )?;
        Ok(())
    }
}

impl Human for v1::EventPage {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        if self.events.is_empty() {
            out.line("No new operation events.")?;
        }
        for event in &self.events {
            event.human(out)?;
        }
        out.detail("Cursor", self.cursor.to_string())?;
        if self.terminal {
            out.line("Operation finished.")?;
        }
        Ok(())
    }
}

impl Human for v1::AppBuild {
    fn human(&self, out: &mut Console<'_>) -> anyhow::Result<()> {
        let state = match self.state() {
            v1::BuildState::Queued => "Queued",
            v1::BuildState::Running => "Running",
            v1::BuildState::DeploymentQueued => "Deployment queued",
            v1::BuildState::Failed => "Failed",
            v1::BuildState::Unspecified => "Unknown",
        };
        out.title("Build status")?;
        out.detail(
            "Build ID",
            value_or_dash(self.id.as_ref().map(|id| id.value.as_str())),
        )?;
        out.detail(
            "App ID",
            value_or_dash(self.app.as_ref().map(|id| id.value.as_str())),
        )?;
        out.detail("Status", state)?;
        out.detail("Commit", &self.commit)?;
        out.detail("Attempts", self.attempts.to_string())?;
        if let Some(image) = &self.image {
            out.detail("Image", image)?;
        }
        if let Some(operation) = &self.operation {
            out.detail("Operation", &operation.value)?;
        }
        failure(out, self.failure.as_ref())?;
        Ok(())
    }
}

impl Human for prost_reflect::DynamicMessage {}
