#[cfg(unix)]
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::{
    collections::{BTreeMap, VecDeque},
    ffi::OsString,
    process::Stdio,
    time::Duration,
};

use anyhow::Context as _;
use clap::{Command, CommandFactory as _, Parser as _};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::{
    Frame,
    layout::{Constraint, Layout},
    style::{Modifier, Style},
    text::Line,
    widgets::{Paragraph, Wrap},
};
#[cfg(unix)]
use rustix::process::{Pid, Signal, kill_process_group};
use tokio::{
    io::{AsyncRead, AsyncReadExt as _},
    process::Command as ChildCommand,
    sync::{mpsc, oneshot},
};

use crate::{Cli, Commands, output};

use super::Theme;

const INPUT_LIMIT: usize = 8192;
const LINE_LIMIT: usize = 8192;
const OUTPUT_LINES: usize = 512;

pub(super) enum Key {
    Stay,
    Close,
    Run(Vec<String>),
}

struct Entry {
    path: String,
    about: String,
}

pub(super) struct Palette {
    entries: Vec<Entry>,
    input: Vec<char>,
    cursor: usize,
    selected: usize,
    error: Option<String>,
}

impl Palette {
    pub(super) fn new() -> Self {
        let mut entries = Vec::new();
        visit(&Cli::command(), "", &mut entries);
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Self {
            entries,
            input: Vec::new(),
            cursor: 0,
            selected: 0,
            error: None,
        }
    }

    fn input(&self) -> String {
        self.input.iter().collect()
    }

    fn suggestions(&self) -> Vec<&Entry> {
        let input = self.input();
        let prefix = input.trim_start();
        self.entries
            .iter()
            .filter(|entry| entry.path.starts_with(prefix))
            .collect()
    }

    fn complete(&mut self, line: String) {
        self.input = line.chars().collect();
        self.cursor = self.input.len();
        self.selected = 0;
    }

    pub(super) fn paste(&mut self, value: &str) {
        let remaining = INPUT_LIMIT.saturating_sub(self.input.len());
        let chars: Vec<_> = value
            .chars()
            .filter(|ch| !ch.is_control())
            .take(remaining)
            .collect();
        let count = chars.len();
        self.input.splice(self.cursor..self.cursor, chars);
        self.cursor += count;
        self.selected = 0;
        self.error = None;
    }

    pub(super) fn key(&mut self, key: KeyEvent) -> Key {
        self.error = None;
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            return Key::Close;
        }
        match key.code {
            KeyCode::Esc => return Key::Close,
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down => {
                self.selected = (self.selected + 1).min(self.suggestions().len().saturating_sub(1))
            }
            KeyCode::Left => self.cursor = self.cursor.saturating_sub(1),
            KeyCode::Right => self.cursor = (self.cursor + 1).min(self.input.len()),
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = self.input.len(),
            KeyCode::Backspace if self.cursor > 0 => {
                self.cursor -= 1;
                self.input.remove(self.cursor);
                self.selected = 0;
            }
            KeyCode::Delete if self.cursor < self.input.len() => {
                self.input.remove(self.cursor);
                self.selected = 0;
            }
            KeyCode::Tab => {
                if let Some(entry) = self.suggestions().get(self.selected) {
                    self.complete(format!("{} ", entry.path));
                }
            }
            KeyCode::F(1) => {
                let input = self.input();
                let selected = self.suggestions().get(self.selected).copied();
                let command = selected.or_else(|| {
                    self.entries
                        .iter()
                        .filter(|entry| {
                            input
                                .trim_start()
                                .strip_prefix(&entry.path)
                                .is_some_and(|tail| {
                                    tail.is_empty() || tail.starts_with(char::is_whitespace)
                                })
                        })
                        .max_by_key(|entry| entry.path.len())
                });
                if let Some(command) = command {
                    let args = command
                        .path
                        .split_whitespace()
                        .map(str::to_owned)
                        .chain(std::iter::once("--help".into()))
                        .collect();
                    return Key::Run(args);
                }
            }
            KeyCode::Enter => {
                let mut args = match shlex::split(&self.input()) {
                    Some(args) => args,
                    None => {
                        self.error =
                            Some("Close the quote or escape sequence before running.".into());
                        return Key::Stay;
                    }
                };
                if args.first().is_some_and(|value| value == "spitzli") {
                    args.remove(0);
                }
                if args.is_empty() {
                    if let Some(entry) = self.suggestions().get(self.selected) {
                        self.complete(format!("{} ", entry.path));
                    }
                } else if Cli::try_parse_from(
                    std::iter::once("spitzli").chain(args.iter().map(String::as_str)),
                )
                .is_ok_and(|cli| matches!(cli.command, Commands::Tui))
                {
                    self.error = Some("The terminal dashboard is already open.".into());
                } else {
                    return Key::Run(args);
                }
            }
            KeyCode::Char(ch)
                if !ch.is_control()
                    && self.input.len() < INPUT_LIMIT
                    && !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                self.input.insert(self.cursor, ch);
                self.cursor += 1;
                self.selected = 0;
            }
            _ => {}
        }
        Key::Stay
    }

    pub(super) fn draw(&self, frame: &mut Frame<'_>, theme: Theme) {
        let area = frame.area();
        let [input, choices, footer] = Layout::vertical([
            Constraint::Length(3),
            Constraint::Min(1),
            Constraint::Length(2),
        ])
        .areas(area);
        let text = self.input();
        let position = self.input[..self.cursor].iter().collect::<String>();
        let offset = Line::raw(position)
            .width()
            .saturating_sub(input.width.saturating_sub(4) as usize);
        frame.render_widget(
            Paragraph::new(text)
                .scroll((0, offset.min(u16::MAX as usize) as u16))
                .block(theme.panel(" Spitzli command palette ")),
            input,
        );
        if input.height >= 3 && input.width >= 4 {
            let position = self.input[..self.cursor].iter().collect::<String>();
            let column = Line::raw(position).width().saturating_sub(offset);
            frame.set_cursor_position((
                input.x + 1 + column.min(input.width.saturating_sub(2) as usize) as u16,
                input.y + 1,
            ));
        }
        let choices_room = choices.height.saturating_sub(2) as usize;
        let start = (self.selected + 1).saturating_sub(choices_room);
        let items: Vec<_> = self
            .suggestions()
            .iter()
            .skip(start)
            .take(choices_room)
            .enumerate()
            .map(|(index, entry)| {
                let style = if index + start == self.selected {
                    Style::new()
                        .fg(theme.accent)
                        .add_modifier(Modifier::REVERSED)
                } else {
                    Style::new().fg(theme.ink)
                };
                Line::styled(format!(" {:<24} {}", entry.path, entry.about), style)
            })
            .collect();
        frame.render_widget(
            Paragraph::new(items).block(theme.panel(" Available commands ")),
            choices,
        );
        let footer_text = self
            .error
            .as_deref()
            .unwrap_or(" ↑↓ Browse   Tab Complete   F1 Options   Enter Run   Esc Back");
        frame.render_widget(
            Paragraph::new(footer_text)
                .style(Style::new().fg(theme.muted))
                .wrap(Wrap { trim: false }),
            footer,
        );
    }
}

fn visit(command: &Command, parent: &str, entries: &mut Vec<Entry>) {
    for subcommand in command.get_subcommands() {
        let name = subcommand.get_name();
        if subcommand.is_hide_set() || name == "tui" {
            continue;
        }
        let path = if parent.is_empty() {
            name.to_owned()
        } else {
            format!("{parent} {name}")
        };
        if subcommand.has_subcommands() {
            visit(subcommand, &path, entries);
        } else {
            entries.push(Entry {
                path,
                about: subcommand
                    .get_about()
                    .map(ToString::to_string)
                    .unwrap_or_default(),
            });
        }
    }
}

pub(crate) type Environment = BTreeMap<&'static str, OsString>;

pub(super) enum Event {
    Output { line: String, stderr: bool },
    Finished(String),
}

pub(super) struct Running {
    pub events: mpsc::Receiver<Event>,
    cancel: Option<oneshot::Sender<()>>,
    #[cfg(unix)]
    group: Option<Pid>,
    #[cfg(unix)]
    reaped: Arc<AtomicBool>,
}

impl Running {
    pub(super) fn start(args: &[String], environment: &Environment) -> anyhow::Result<Self> {
        let mut command = ChildCommand::new(std::env::current_exe()?);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .args(args)
            .envs(environment)
            .env("NO_COLOR", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        #[cfg(unix)]
        let group = child
            .id()
            .and_then(|id| i32::try_from(id).ok())
            .and_then(Pid::from_raw);
        let (sender, events) = mpsc::channel(32);
        let mut stdout = tokio::spawn(pump(
            child.stdout.take().context("missing command stdout")?,
            sender.clone(),
            false,
        ));
        let mut stderr = tokio::spawn(pump(
            child.stderr.take().context("missing command stderr")?,
            sender.clone(),
            true,
        ));
        let (cancel, canceled) = oneshot::channel();
        #[cfg(unix)]
        let reaped = Arc::new(AtomicBool::new(false));
        #[cfg(unix)]
        let completed = reaped.clone();
        tokio::spawn(async move {
            let (status, cancelled) = tokio::select! {
                status = child.wait() => (status, false),
                _ = canceled => {
                    #[cfg(windows)]
                    let _ = child.start_kill();
                    #[cfg(unix)]
                    if let Some(group) = group { let _ = kill_process_group(group, Signal::KILL); }
                    (child.wait().await, true)
                }
            };
            #[cfg(unix)]
            completed.store(true, Ordering::Release);
            if tokio::time::timeout(Duration::from_secs(2), async {
                let _ = tokio::join!(&mut stdout, &mut stderr);
            })
            .await
            .is_err()
            {
                stdout.abort();
                stderr.abort();
            }
            let message = match status {
                _ if cancelled => "Cancelled".into(),
                Ok(status) if status.success() => "Finished successfully".into(),
                Ok(status) => format!("Finished with {status}"),
                Err(error) => format!("Could not wait for command: {error}"),
            };
            let _ = sender.send(Event::Finished(message)).await;
        });
        Ok(Self {
            events,
            cancel: Some(cancel),
            #[cfg(unix)]
            group,
            #[cfg(unix)]
            reaped,
        })
    }

    pub(super) fn cancel(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            let _ = cancel.send(());
        }
    }

    pub(super) fn done(&mut self) {
        #[cfg(unix)]
        {
            self.group = None;
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(group) = self.group.take()
            && !self.reaped.load(Ordering::Acquire)
        {
            let _ = kill_process_group(group, Signal::KILL);
        }
        self.cancel();
    }
}

async fn pump(mut reader: impl AsyncRead + Unpin, sender: mpsc::Sender<Event>, stderr: bool) {
    let mut buffer = [0; 4096];
    let mut line = Vec::new();
    let mut clipped = false;
    loop {
        let count = match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => count,
        };
        for part in buffer[..count].split_inclusive(|byte| *byte == b'\n') {
            let end = part.ends_with(b"\n");
            let part = if end { &part[..part.len() - 1] } else { part };
            let room = LINE_LIMIT.saturating_sub(line.len());
            line.extend_from_slice(&part[..part.len().min(room)]);
            clipped |= part.len() > room;
            if end {
                if send_line(&sender, &line, stderr, clipped).await.is_err() {
                    return;
                }
                line.clear();
                clipped = false;
            }
        }
    }
    if !line.is_empty() {
        let _ = send_line(&sender, &line, stderr, clipped).await;
    }
}

async fn send_line(
    sender: &mpsc::Sender<Event>,
    line: &[u8],
    stderr: bool,
    clipped: bool,
) -> Result<(), mpsc::error::SendError<Event>> {
    let text = String::from_utf8_lossy(line);
    let mut text = output::clean(text.trim_end_matches('\r'));
    if clipped {
        text.push_str(" …");
    }
    sender.send(Event::Output { line: text, stderr }).await
}

pub(super) struct CommandView {
    pub running: Option<Running>,
    status: String,
    rows: VecDeque<(String, bool)>,
    scroll: usize,
}

impl CommandView {
    pub(super) fn new(run: anyhow::Result<Running>) -> Self {
        let (running, status) = match run {
            Ok(run) => (Some(run), "Running".to_owned()),
            Err(error) => (None, format!("Could not start command: {error}")),
        };
        Self {
            running,
            status,
            rows: VecDeque::new(),
            scroll: 0,
        }
    }

    pub(super) fn event(&mut self, event: Option<Event>) {
        match event {
            Some(Event::Output { line, stderr }) => {
                if self.rows.len() == OUTPUT_LINES {
                    self.rows.pop_front();
                }
                self.rows.push_back((line, stderr));
            }
            Some(Event::Finished(status)) => {
                self.status = status;
                if let Some(mut run) = self.running.take() {
                    run.done();
                }
            }
            None => {
                if let Some(mut run) = self.running.take() {
                    run.done();
                }
                self.status = "Command output closed".into();
            }
        }
    }

    pub(super) fn key(&mut self, key: KeyEvent) -> bool {
        match key.code {
            KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                if let Some(run) = &mut self.running {
                    run.cancel();
                    self.status = "Cancelling".into();
                } else {
                    return true;
                }
            }
            KeyCode::Esc | KeyCode::Char('q') if self.running.is_none() => return true,
            KeyCode::Home => self.scroll = self.rows.len().saturating_sub(1),
            KeyCode::End => self.scroll = 0,
            KeyCode::Up => self.scroll = (self.scroll + 1).min(self.rows.len().saturating_sub(1)),
            KeyCode::PageUp => {
                self.scroll = (self.scroll + 12).min(self.rows.len().saturating_sub(1))
            }
            KeyCode::Down => self.scroll = self.scroll.saturating_sub(1),
            KeyCode::PageDown => self.scroll = self.scroll.saturating_sub(12),
            _ => {}
        }
        false
    }

    pub(super) fn draw(&self, frame: &mut Frame<'_>, theme: Theme) {
        let [view, footer] =
            Layout::vertical([Constraint::Min(1), Constraint::Length(2)]).areas(frame.area());
        let visible = usize::from(view.height.saturating_sub(2)).max(1);
        let width = usize::from(view.width.saturating_sub(2)).max(1);
        let tail = {
            let mut used = 0;
            self.rows
                .iter()
                .enumerate()
                .rev()
                .take_while(|(_, (line, _))| {
                    used += Line::raw(line.as_str()).width().max(1).div_ceil(width);
                    used <= visible
                })
                .last()
                .map_or_else(|| self.rows.len().saturating_sub(1), |(index, _)| index)
        };
        let lines: Vec<_> = self
            .rows
            .iter()
            .skip(tail.saturating_sub(self.scroll))
            .take(visible)
            .map(|(line, stderr)| {
                Line::styled(
                    line.as_str(),
                    Style::new().fg(if *stderr { theme.idle } else { theme.ink }),
                )
            })
            .collect();
        frame.render_widget(
            Paragraph::new(lines)
                .wrap(Wrap { trim: false })
                .block(theme.panel(" Command output ")),
            view,
        );
        let keys = if self.running.is_some() {
            " ↑↓ Scroll   End Follow   Ctrl+C Cancel"
        } else {
            " ↑↓ Scroll   End Follow   Esc Back"
        };
        frame.render_widget(
            Paragraph::new(vec![
                Line::styled(
                    format!(" {}", self.status),
                    Style::new().fg(theme.accent).bold(),
                ),
                Line::styled(keys, Style::new().fg(theme.muted)),
            ]),
            footer,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog_lists_nested_generated_commands_and_preserves_quoted_args() {
        let mut palette = Palette::new();
        let names: Vec<_> = palette
            .entries
            .iter()
            .map(|item| item.path.as_str())
            .collect();
        for expected in [
            "auth login",
            "addon run",
            "extension-read",
            "apps list",
            "operations watch",
            "storage list",
            "storage get",
            "storage upload",
            "storage download",
            "storage delete",
            "dist build",
            "config set",
            "completions",
            "deploy",
        ] {
            assert!(names.contains(&expected), "{expected} missing");
        }
        assert!(!names.contains(&"tui"));
        assert!(!names.contains(&"__extension-read"));
        palette.paste("auth login 'user with spaces' --no-browser");
        let Key::Run(words) = palette.key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)) else {
            panic!("expected command");
        };
        assert_eq!(words, ["auth", "login", "user with spaces", "--no-browser"]);
    }
}
