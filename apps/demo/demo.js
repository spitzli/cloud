const byId = id => document.getElementById(id);
const workspace = byId('workspace');
const notice = byId('notice');
const domainApp = byId('domain-app');
const appSelectors = [...document.querySelectorAll('[data-app-select]')];
const builds = new Map();
let active = 'apps';
let loading = 0;

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = String(value);
  if (className) element.className = className;
  return element;
}

function message(text, error = false) {
  notice.textContent = text;
  notice.classList.toggle('error', error);
}

function preview(result) {
  const status = byId('reply-status');
  status.textContent = `HTTP ${result.status}`;
  status.dataset.error = String(result.status >= 400);
  byId('reply-path').textContent = `${result.method} ${result.path}`;
  byId('reply-body').textContent = result.body === null
    ? 'Keine Antwortdaten'
    : typeof result.body === 'string' ? result.body : JSON.stringify(result.body, null, 2);
}

async function call(action, fields, key = workspace.value) {
  const response = await fetch('/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, workspace: key, ...fields }),
  });
  if (!response.ok) throw new Error('Die lokale Testkonsole ist nicht erreichbar.');
  return response.json();
}

function setOptions(select, items, label, value = item => item.id) {
  const previous = select.value;
  select.replaceChildren(...items.map(item => {
    const option = node('option', label(item));
    option.value = value(item);
    return option;
  }));
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
}

function button(text, action, fields) {
  const element = node('button', text, 'secondary');
  element.type = 'button';
  element.addEventListener('click', () => void run(action, fields, element));
  return element;
}

function item(title, detail, actions = []) {
  const row = node('div', undefined, 'item');
  const description = node('div');
  description.append(node('b', title));
  if (detail) description.append(node('small', detail));
  row.append(description);
  if (actions.length) {
    const controls = node('div', undefined, 'buttons');
    controls.append(...actions);
    row.append(controls);
  }
  return row;
}

function rows(target, elements, empty, surface = false) {
  target.replaceChildren();
  const container = surface ? node('div', undefined, 'surface') : target;
  container.append(...(elements.length ? elements : [node('div', empty, 'item empty')]));
  if (surface) target.append(container);
}

function phase(state) {
  return ({
    RESOURCE_STATE_READY: 'Bereit',
    RESOURCE_STATE_PENDING: 'Wartet auf Bereitstellung',
    RESOURCE_STATE_FAILED: 'Fehlgeschlagen',
    BUILD_STATE_QUEUED: 'In Warteschlange',
    BUILD_STATE_RUNNING: 'Build läuft',
    BUILD_STATE_DEPLOYMENT_QUEUED: 'Deployment angenommen',
    BUILD_STATE_FAILED: 'Build fehlgeschlagen',
    awaiting_dns: 'DNS-Nachweis offen',
    routing_pending: 'Routing und TLS offen',
    active: 'HTTPS bestätigt',
    pausing: 'Wird pausiert',
    paused: 'Pausiert, Hostname bleibt reserviert',
    removing: 'Route wird entfernt',
    challenge_expired: 'DNS-Nachweis abgelaufen',
    registered: 'Bereich registriert',
  })[state] ?? String(state ?? '');
}

async function refresh() {
  const revision = ++loading;
  const key = workspace.value;
  const page = active;
  if (!key) return;
  const current = () => revision === loading && key === workspace.value && page === active;
  if (page === 'apps' || page === 'domains') {
    const apps = await call('apps.list', {}, key);
    if (!current()) return;
    const items = (apps.body?.items ?? apps.body?.apps ?? []).map(app => ({
      id: app.id.value,
      name: app.name,
      state: app.state,
      generation: app.generation,
    }));
    for (const select of appSelectors) setOptions(select, items, app => app.name);
    if (page === 'apps') {
      rows(byId('app-list'), items.map(app => item(app.name,
        `${phase(app.state)} · Generation ${app.generation}`, [
          button('Status abfragen', 'apps.get', { app: app.id }),
        ])), 'Hier sind noch keine Apps.');
      const lastBuild = builds.get(key);
      if (lastBuild) {
        rows(byId('builds-list'), [item('Letzter Testbuild', phase(lastBuild.state), [
          button('Buildstatus abfragen', 'builds.get', { app: lastBuild.app, build: lastBuild.id }),
        ])], '', true);
      } else {
        byId('builds-list').replaceChildren();
      }
    } else {
      const domains = domainApp.value ? await call('domains.list', { app: domainApp.value }, key) : null;
      if (!current()) return;
      rows(byId('domain-list'), (domains?.body?.items ?? []).map(domain => {
        const fields = { app: domainApp.value, domain: domain.id };
        const actions = [button('Entfernen', 'domains.remove', fields)];
        if (domain.challenge && domain.status === 'awaiting_dns') {
          actions.unshift(button('DNS prüfen', 'domains.verify', fields));
          actions.unshift(button('TXT lokal setzen', 'domains.publish', fields));
        }
        const row = item(domain.hostname, phase(domain.status), actions);
        if (domain.challenge && domain.status === 'awaiting_dns') {
          row.firstElementChild.append(node('code', `${domain.challenge.name} TXT ${domain.challenge.value}`));
        }
        return row;
      }), 'Für diese App sind noch keine Domains registriert.', true);
    }
  } else if (page === 'identity') {
    const result = await call('identity.list', {}, key);
    if (!current()) return;
    const state = result.body ?? {};
    const accounts = (state.serviceAccounts ?? []).filter(entry => entry.active);
    const providers = (state.providers ?? []).filter(entry => entry.active);
    const bindings = (state.bindings ?? []).filter(entry => entry.active);
    setOptions(byId('service-account'), accounts, entry => entry.name);
    setOptions(byId('trust-provider'), providers, entry => entry.name);
    const entries = [
      ...accounts.map(entry => item(entry.name, 'Dienstkonto', [
        button('Deaktivieren', 'identity.disable', { kind: 'service-accounts', id: entry.id }),
      ])),
      ...providers.map(entry => item(entry.name, entry.audience, [
        button('Deaktivieren', 'identity.disable', { kind: 'providers', id: entry.id }),
      ])),
      ...bindings.map(entry => {
        const actions = [button('Deaktivieren', 'identity.disable', { kind: 'bindings', id: entry.id })];
        if (entry.grantActive === true) {
          actions.unshift(button('Projektzugriff widerrufen', 'identity.project-revoke', { id: entry.id }));
        } else if (entry.grantActive === undefined) {
          actions.unshift(button('Projekt-Leserechte zuweisen', 'identity.project-grant', { id: entry.id }));
        }
        const detail = entry.grantActive === true ? 'Aktiver Projektzugriff (apps.read)'
          : entry.grantActive === false ? 'Projektzugriff widerrufen' : 'Aktives Impersonation-Binding';
        return item(entry.subject, detail, actions);
      }),
    ];
    rows(byId('identity-list'), entries, 'Es gibt noch keine Workload-Identitäten.', true);
  } else if (page === 'storage') {
    const result = await call('storage.list', {}, key);
    if (!current()) return;
    rows(byId('storage-list'), (result.body?.items ?? []).map(area => item(area.name,
      `${area.backend.toUpperCase()} · ${Intl.NumberFormat('de-CH').format(Number(area.quotaBytes))} Bytes`, [
        button('Bereich lesen', 'storage.get', { area: area.id }),
      ])), 'Für diesen Workspace sind noch keine Dateibereiche registriert.');
  } else if (page === 'updates') {
    const result = await call('updates.read', {}, key);
    if (!current() || result.status >= 400) return;
    const { phase, components, installed, candidates } = result.body;
    byId('update-state').textContent = phase === 'rolling' ? 'Demo-Rollout läuft …'
      : phase === 'blocked' ? 'Der Rollout benötigt eine Prüfung.'
      : candidates.length ? 'Ein freigegebenes Update ist verfügbar.' : 'Die Demo-Installation ist aktuell.';
    rows(byId('update-installed'), components.map(component => item(component.title, component.version, [])), 'Fleet bestätigt den neuen Stand nach dem Rollout.');
    rows(byId('update-candidates'), candidates.map(candidate => item('Freigegebener Demo-Release', candidate.changes.map(change =>
      `${change.title} ${change.installed ?? 'neu'} → ${change.available}`).join(' · '), [
      button('Update starten', 'updates.apply', { current: installed, target: candidate.revision, approval: candidate.approval }),
    ])), 'Keine weiteren freigegebenen Updates.');
    if (phase === 'rolling') setTimeout(() => { if (current()) void refresh(); }, 600);
  } else if (page === 'mail') {
    const result = await call('mail.config', {}, key);
    if (!current() || result.status >= 400) return;
    const smtp = result.body.smtp;
    byId('mail-endpoint').textContent = smtp ? `${smtp.sender_address} · ${smtp.host}:${smtp.port} · Mailpit` : 'SMTP ist noch nicht eingerichtet.';
    byId('mail-sender-name').value = smtp?.sender_name ?? '';
    byId('mail-revision').value = result.body.revision;
  } else if (page === 'operations') {
    const result = await call('metrics.get', {}, key);
    if (!current()) return;
    const grouped = new Map();
    const source = typeof result.body === 'string' ? result.body : '';
    for (const match of source.matchAll(/^spitzli_queue_([a-z_]+)\{queue="([a-z_]+)"\} ([\d.]+)$/gm)) {
      const [, metric, queue, value] = match;
      const metrics = grouped.get(queue) ?? {};
      metrics[metric] = Number(value);
      grouped.set(queue, metrics);
    }
    const titles = { provisioning: 'Provisionierung', build: 'Builds', github_report: 'GitHub-Reports' };
    rows(byId('metrics-list'), [...grouped].map(([queue, m]) => item(titles[queue] ?? queue,
      `${m.waiting} wartend · ${m.leased} aktiv · ${m.failed} Fehler · ${m.retried} wiederholt · ältester ${Math.round(m.oldest_waiting_seconds)} s`)),
    'Keine Metriken verfügbar.');
  }
}

async function run(action, fields, trigger) {
  const key = workspace.value;
  if (action === 'updates.apply' && !window.confirm('Den freigegebenen Demo-Rollout jetzt starten?')) return;
  if (trigger) trigger.disabled = true;
  try {
    const result = await call(action, fields, key);
    preview(result);
    const denied = action === 'test.isolation' && [403, 404].includes(result.status);
    if (denied) {
      message('Mandantentrennung bestätigt. Der andere Workspace bleibt gesperrt.');
    } else if (result.status >= 400) {
      message('Der Core hat die Anfrage abgelehnt. Details stehen in der API-Antwort.', true);
    } else {
      message(action === 'domains.publish' ? 'TXT-Eintrag im lokalen DNS hinterlegt.' : 'Anfrage erfolgreich.');
    }
    if (result.status < 400 && ['builds.start', 'builds.get'].includes(action)) {
      builds.set(key, { app: fields.app, id: result.body.id?.value, state: result.body.state });
    }
    if (key === workspace.value) await refresh();
  } catch (error) {
    message(error.message, true);
  } finally {
    if (trigger) trigger.disabled = false;
  }
}

async function sendMail(fields, button) {
  button.disabled = true;
  const indicator = byId('mail-state');
  indicator.textContent = 'Wird eingereiht …';
  try {
    const accepted = await call('mail.send', fields);
    preview(accepted);
    if (accepted.status !== 202) {
      indicator.textContent = 'Die Testnachricht wurde abgelehnt.';
      return;
    }
    indicator.textContent = 'In der Warteschlange';
    const labels = { accepted: 'Vom Testpostfach angenommen', failed: 'Versand fehlgeschlagen', unknown: 'Versandstatus unklar' };
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 750));
      const result = await call('mail.status', { id: accepted.body.id });
      if (result.status === 200 && labels[result.body.state]) {
        indicator.textContent = labels[result.body.state];
        return;
      }
    }
  } catch (error) {
    message(error.message, true);
  } finally { button.disabled = false; }
}

function route() {
  const hash = location.hash.slice(1);
  active = [...document.querySelectorAll('[data-section]')].some(link => link.dataset.section === hash) ? hash : 'apps';
  for (const panel of document.querySelectorAll('[data-page]')) panel.hidden = panel.id !== active;
  for (const link of document.querySelectorAll('[data-section]')) {
    if (link.dataset.section === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  void refresh().catch(error => message(error.message, true));
}

for (const form of document.querySelectorAll('form[data-action]')) {
  form.addEventListener('submit', event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    if (form.dataset.action.startsWith('domains.')) fields.app = domainApp.value;
    if (form.dataset.action === 'mail.save') fields.revision = Number(fields.revision);
    if (form.dataset.action === 'mail.send') {
      void sendMail(fields, event.submitter);
    } else {
      void run(form.dataset.action, fields, event.submitter);
    }
  });
}
window.addEventListener('hashchange', route);
workspace.addEventListener('change', route);
domainApp.addEventListener('change', route);
byId('isolation').addEventListener('click', event => void run('test.isolation', {}, event.currentTarget));
byId('update-refresh').addEventListener('click', () => void refresh());
byId('metrics-refresh').addEventListener('click', event => void run('metrics.get', {}, event.currentTarget));

try {
  const setup = await fetch('/api/demo').then(response => response.json());
  byId('mail-inbox').href = setup.mailInbox;
  setOptions(workspace, setup.workspaces, item => item.name, item => item.key);
  workspace.disabled = false;
  byId('isolation').disabled = false;
  route();
} catch (error) {
  message(error.message, true);
}
