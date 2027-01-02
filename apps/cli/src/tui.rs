use std::{io::IsTerminal as _, path::Path};

use anyhow::{Context as _, ensure};
use crossterm::event::{Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use futures_util::StreamExt as _;
use ratatui::{
    DefaultTerminal, Frame,
    layout::{Constraint, Layout},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Borders, List, ListItem, ListState, Paragraph, Wrap},
};

use crate::auth::{self, Account};

mod palette;
pub(crate) use palette::Environment;
use palette::{CommandView, Palette, Running};

#[derive(Clone, Copy)]
struct Theme {
    background: Color,
    panel: Color,
    ink: Color,
    muted: Color,
    border: Color,
    accent: Color,
    selection: Color,
    idle: Color,
}

impl Theme {
    const COLOR: Self = Self {
        background: Color::Rgb(12, 19, 28),
        panel: Color::Rgb(19, 29, 42),
        ink: Color::Rgb(228, 238, 245),
        muted: Color::Rgb(160, 181, 197),
        border: Color::Rgb(76, 101, 122),
        accent: Color::Rgb(116, 229, 199),
        selection: Color::Rgb(34, 64, 71),
        idle: Color::Rgb(251, 198, 129),
    };
    const MONO: Self = Self {
        background: Color::Reset,
        panel: Color::Reset,
        ink: Color::Reset,
        muted: Color::Reset,
        border: Color::Reset,
        accent: Color::Reset,
        selection: Color::Reset,
        idle: Color::Reset,
    };

    fn panel(self, title: &'static str) -> Block<'static> {
        Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::new().fg(self.border))
            .style(Style::new().bg(self.panel).fg(self.ink))
            .title(Line::from(title).style(Style::new().fg(self.accent).bold()))
    }
}

enum Action {
    Close,
    Login,
    Palette,
}

struct Dashboard {
    accounts: Vec<Account>,
    visible: Vec<usize>,
    selection: ListState,
    filter: String,
    editing: bool,
    notice: Option<String>,
}

impl Dashboard {
    fn new(accounts: Vec<Account>) -> Self {
        let selection = ListState::default().with_selected(
            accounts
                .iter()
                .position(|account| account.active)
                .or_else(|| (!accounts.is_empty()).then_some(0)),
        );
        Self {
            visible: (0..accounts.len()).collect(),
            accounts,
            selection,
            filter: String::new(),
            editing: false,
            notice: None,
        }
    }

    fn selected(&self) -> Option<&Account> {
        self.selection
            .selected()
            .and_then(|index| self.visible.get(index))
            .and_then(|index| self.accounts.get(*index))
    }

    fn refresh(&mut self, accounts: Vec<Account>) {
        let selected = self.selected().map(|account| account.id.clone());
        self.accounts = accounts;
        self.refilter(selected.as_deref());
    }

    fn refilter(&mut self, selected: Option<&str>) {
        let query = self.filter.to_lowercase();
        self.visible = self
            .accounts
            .iter()
            .enumerate()
            .filter_map(|(index, account)| {
                (account.account.to_lowercase().contains(&query)
                    || account.issuer.to_lowercase().contains(&query))
                .then_some(index)
            })
            .collect();
        let selection = selected.and_then(|id| {
            self.visible
                .iter()
                .position(|index| self.accounts[*index].id == id)
        });
        self.selection
            .select(selection.or_else(|| (!self.visible.is_empty()).then_some(0)));
        *self.selection.offset_mut() = 0;
    }

    fn key(&mut self, key: KeyEvent, path: &Path) -> anyhow::Result<Option<Action>> {
        if key.kind == KeyEventKind::Release {
            return Ok(None);
        }
        if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
            return Ok(Some(Action::Close));
        }
        self.notice = None;
        if self.editing {
            match key.code {
                KeyCode::Esc => {
                    self.editing = false;
                    self.filter.clear();
                    self.refilter(None);
                }
                KeyCode::Enter => self.editing = false,
                KeyCode::Backspace => {
                    self.filter.pop();
                    self.refilter(None);
                }
                KeyCode::Char(ch)
                    if !ch.is_control()
                        && self.filter.chars().count() < 128
                        && !key
                            .modifiers
                            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
                {
                    self.filter.push(ch);
                    self.refilter(None);
                }
                _ => {}
            }
            return Ok(None);
        }

        let count = self.visible.len();
        let current = self.selection.selected().unwrap_or_default();
        match key.code {
            KeyCode::Char('q') | KeyCode::Esc => return Ok(Some(Action::Close)),
            KeyCode::Char('n') => return Ok(Some(Action::Login)),
            KeyCode::Char(':') => return Ok(Some(Action::Palette)),
            KeyCode::Char('/') => self.editing = true,
            KeyCode::Char('r') => self.refresh(auth::accounts(path)?),
            KeyCode::Down | KeyCode::Char('j') if count > 0 => {
                self.selection.select(Some((current + 1).min(count - 1)))
            }
            KeyCode::Up | KeyCode::Char('k') if count > 0 => {
                self.selection.select(Some(current.saturating_sub(1)))
            }
            KeyCode::Home if count > 0 => self.selection.select(Some(0)),
            KeyCode::End if count > 0 => self.selection.select(Some(count - 1)),
            KeyCode::Enter => {
                if let Some(selected) = self.selected() {
                    let id = selected.id.clone();
                    self.refresh(auth::accounts(path)?);
                    match self.accounts.iter().find(|account| account.id == id) {
                        Some(account) if account.expired => {
                            self.notice = Some("Session expired. Press n to sign in again.".into())
                        }
                        Some(account) if account.active => {
                            self.notice = Some("This account is already active.".into())
                        }
                        Some(_) => {
                            auth::select(path, &id)?;
                            self.refresh(auth::accounts(path)?);
                            self.notice = Some("Active account updated.".into());
                        }
                        None => self.notice = Some("This account is no longer saved.".into()),
                    }
                }
            }
            _ => {}
        }
        Ok(None)
    }
}

fn display(value: &str) -> String {
    value.chars().filter(|ch| !ch.is_control()).collect()
}

fn label(account: &Account) -> &'static str {
    match (account.active, account.expired) {
        (true, true) => "ACTIVE · EXPIRED",
        (true, false) => "ACTIVE",
        (false, true) => "EXPIRED",
        (false, false) => "SAVED",
    }
}

fn draw(frame: &mut Frame<'_>, dashboard: &mut Dashboard, theme: Theme) {
    let area = frame.area();
    frame.render_widget(
        Block::default().style(Style::new().bg(theme.background).fg(theme.ink)),
        area,
    );
    if area.height < 6 || area.width < 18 {
        frame.render_widget(
            Paragraph::new("Resize terminal · q quits").wrap(Wrap { trim: true }),
            area,
        );
        return;
    }
    let inner = area.inner(ratatui::layout::Margin::new(u16::from(area.width >= 42), 0));
    let full = inner.height >= 17;
    let [header, filter, body, footer] = Layout::vertical([
        Constraint::Length(if full { 3 } else { 1 }),
        Constraint::Length(1),
        Constraint::Min(2),
        Constraint::Length(if full { 3 } else { 2 }),
    ])
    .areas(inner);

    let mut heading = vec![Line::from(vec![
        Span::styled(" SPITZLI CLOUD ", Style::new().fg(theme.accent).bold()),
        Span::styled(" / Accounts", Style::new().fg(theme.ink)),
    ])];
    if full {
        heading.push(Line::from(Span::styled(
            " Switch the identity used by your local CLI.",
            Style::new().fg(theme.muted),
        )));
    }
    frame.render_widget(Paragraph::new(heading), header);

    let query = if dashboard.filter.is_empty() && !dashboard.editing {
        "Press / to filter".into()
    } else {
        format!(
            "{}{}",
            dashboard.filter,
            if dashboard.editing { "▏" } else { "" }
        )
    };
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(" / ", Style::new().fg(theme.accent).bold()),
            Span::styled(query, Style::new().fg(theme.muted)),
        ])),
        filter,
    );

    if dashboard.accounts.is_empty() {
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(""),
                Line::styled(" No accounts saved", Style::new().fg(theme.ink).bold()),
                Line::styled(
                    " Press n to open Spitzli sign-in in your browser.",
                    Style::new().fg(theme.muted),
                ),
            ])
            .block(theme.panel(" Saved accounts "))
            .wrap(Wrap { trim: false }),
            body,
        );
    } else {
        let (list_area, detail_area) = if inner.width >= 72 && body.height >= 9 {
            let [list, detail] =
                Layout::horizontal([Constraint::Percentage(54), Constraint::Percentage(46)])
                    .spacing(1)
                    .areas(body);
            (list, Some(detail))
        } else if body.height >= 16 {
            let [list, detail] =
                Layout::vertical([Constraint::Min(4), Constraint::Length(9)]).areas(body);
            (list, Some(detail))
        } else {
            (body, None)
        };
        let details = dashboard.selected().map(|account| {
            let status = if account.expired {
                theme.idle
            } else {
                theme.accent
            };
            vec![
                Line::styled(
                    format!(" {}", display(&account.account)),
                    Style::new().fg(theme.ink).bold(),
                ),
                Line::styled(
                    format!(" {}", label(account)),
                    Style::new().fg(status).bold(),
                ),
                Line::from(""),
                Line::styled(" ISSUER", Style::new().fg(theme.muted).bold()),
                Line::from(format!(" {}", display(&account.issuer))),
                Line::styled(" CORE ENDPOINT", Style::new().fg(theme.muted).bold()),
                Line::from(format!(
                    " {}",
                    account
                        .endpoint
                        .as_deref()
                        .map(display)
                        .unwrap_or_else(|| "Not configured".into())
                )),
            ]
        });
        if dashboard.visible.is_empty() {
            frame.render_widget(
                Paragraph::new(" No accounts match the filter.")
                    .block(theme.panel(" Saved accounts "))
                    .wrap(Wrap { trim: false }),
                list_area,
            );
        } else {
            let rows = dashboard.visible.iter().map(|index| {
                let account = &dashboard.accounts[*index];
                let marker = if account.expired {
                    "Expired  "
                } else if account.active {
                    "Active   "
                } else {
                    "Saved    "
                };
                let status = if account.expired {
                    theme.idle
                } else if account.active {
                    theme.accent
                } else {
                    theme.muted
                };
                ListItem::new(Line::from(vec![
                    Span::styled(marker, Style::new().fg(status)),
                    Span::raw(display(&account.account)),
                ]))
            });
            let highlight = if theme.selection == Color::Reset {
                Style::new().add_modifier(Modifier::REVERSED)
            } else {
                Style::new().bg(theme.selection).fg(theme.ink).bold()
            };
            let list = List::new(rows)
                .block(theme.panel(" Saved accounts "))
                .highlight_symbol(" › ")
                .highlight_style(highlight);
            frame.render_stateful_widget(list, list_area, &mut dashboard.selection);
        }
        if let Some(area) = detail_area {
            frame.render_widget(
                Paragraph::new(details.unwrap_or_default())
                    .block(theme.panel(" Details "))
                    .wrap(Wrap { trim: false }),
                area,
            );
        }
    }

    let keys = if dashboard.editing {
        " Enter apply   Esc clear"
    } else if inner.width >= 56 {
        " ↑↓ Move   Enter Activate   : Commands   n Sign in   q Quit"
    } else {
        " ↑↓ Move · : Commands · q Quit"
    };
    let mut lines = vec![Line::styled(keys, Style::new().fg(theme.muted))];
    if let Some(notice) = &dashboard.notice {
        lines.push(Line::styled(
            format!(" {notice}"),
            Style::new().fg(theme.accent),
        ));
    }
    frame.render_widget(Paragraph::new(lines), footer);
}

struct Terminal(DefaultTerminal);

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = crossterm::execute!(std::io::stdout(), crossterm::event::DisableBracketedPaste);
        let _ = ratatui::try_restore();
    }
}

pub async fn open(path: &Path, environment: &Environment) -> anyhow::Result<()> {
    ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "spitzli tui needs a terminal; use spitzli auth list for redirected output"
    );
    let colors = std::env::var_os("NO_COLOR").is_none();
    let theme = if colors { Theme::COLOR } else { Theme::MONO };
    let mut dashboard = Dashboard::new(auth::accounts(path)?);
    let mut palette = None::<Palette>;
    let mut command = None::<CommandView>;
    #[cfg(windows)]
    let mut terminate = tokio::signal::windows::ctrl_break()?;
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    let mut terminal =
        Terminal(ratatui::try_init().context("open the Spitzli terminal dashboard")?);
    crossterm::execute!(std::io::stdout(), crossterm::event::EnableBracketedPaste)?;
    let mut terminal_events = EventStream::new();

    loop {
        terminal.0.draw(|frame| match (&command, &palette) {
            (Some(command), _) => command.draw(frame, theme),
            (_, Some(palette)) => palette.draw(frame, theme),
            _ => draw(frame, &mut dashboard, theme),
        })?;
        let running = command.as_mut().and_then(|view| view.running.as_mut());
        let event = tokio::select! {
            _ = terminate.recv() => return Ok(()),
            result = &mut interrupt => {
                result?;
                return Ok(());
            }
            event = async {
                match running {
                    Some(running) => running.events.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some(view) = &mut command { view.event(event); }
                continue;
            }
            event = terminal_events.next() => event,
        };
        match event.transpose()? {
            Some(Event::Key(key)) if key.kind != KeyEventKind::Release => {
                if let Some(view) = &mut command {
                    if view.key(key) {
                        command = None;
                        dashboard.refresh(auth::accounts(path)?);
                    }
                } else if let Some(input) = &mut palette {
                    match input.key(key) {
                        palette::Key::Stay => {}
                        palette::Key::Close => palette = None,
                        palette::Key::Run(args) => {
                            command = Some(CommandView::new(Running::start(&args, environment)));
                        }
                    }
                } else {
                    match dashboard.key(key, path)? {
                        Some(Action::Close) => return Ok(()),
                        Some(Action::Palette) => palette = Some(Palette::new()),
                        Some(Action::Login) => {
                            command = Some(CommandView::new(Running::start(
                                &["login".into()],
                                environment,
                            )));
                        }
                        None => {}
                    }
                }
            }
            Some(Event::Paste(text)) if command.is_none() => {
                if let Some(input) = &mut palette {
                    input.paste(&text);
                } else if dashboard.editing {
                    let remaining = 128_usize.saturating_sub(dashboard.filter.chars().count());
                    dashboard
                        .filter
                        .extend(text.chars().filter(|ch| !ch.is_control()).take(remaining));
                    dashboard.refilter(None);
                }
            }
            None => return Ok(()),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::{Terminal, backend::TestBackend};

    fn screenshot(width: u16, height: u16, dashboard: &mut Dashboard) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal
            .draw(|frame| draw(frame, dashboard, Theme::MONO))
            .unwrap();
        let buffer = terminal.backend().buffer();
        (0..height)
            .map(|row| {
                (0..width)
                    .map(|col| buffer[(col, row)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn account_dashboard_adapts_and_shows_empty_and_filtered_states() {
        let mut dashboard = Dashboard::new(vec![Account {
            id: "alice".into(),
            account: "alice@example.test".into(),
            issuer: "https://auth.spitzli.cloud/".into(),
            endpoint: None,
            active: true,
            expired: false,
        }]);

        let wide = screenshot(100, 24, &mut dashboard);
        assert!(wide.contains("alice@example.test") && wide.contains("Not configured"));
        let narrow = screenshot(43, 16, &mut dashboard);
        assert!(narrow.contains("Active") && narrow.contains("alice@example.test"));
        assert!(!narrow.contains("Details"));
        dashboard.filter = "missing".into();
        dashboard.refilter(None);
        assert!(screenshot(100, 24, &mut dashboard).contains("No accounts match the filter"));
        assert!(screenshot(100, 24, &mut Dashboard::new(vec![])).contains("No accounts saved"));
    }
}
