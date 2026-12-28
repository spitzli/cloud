export type Setup = { workspaces: { key: string; name: string }[]; mailInbox: string };
export type Fields = Record<string, unknown>;
export type Reply<T = unknown> = { method: string; path: string; status: number; body: T };
export type App = { id: {value:string}; name: string; state: string; generation: number };
export type Build = { app: string; id: string; state: string };
export type Domain = { id: string; hostname: string; status: string; challenge?: {name:string;value:string} };
export type Identity = { id: string; name: string; active: boolean; audience: string; subject: string; grantActive?: boolean };
export type Directory = {serviceAccounts?: Identity[]; providers?: Identity[]; bindings?: Identity[]};
export type Area = { id: string; name: string; backend: string; quotaBytes: string };
type Component = {title:string;version:string};
type Candidate = {revision:string;approval:string;changes:{title:string;installed?:string;available:string}[]};
export type Updates = {phase:string;installed:string;components:Component[];candidates:Candidate[]};
export type Mail = {revision:number;smtp?:{sender_address:string;host:string;port:number;sender_name:string}};
export type Row = { title: string; detail: string; code?: string; actions?: {label:string;action:string;fields:Fields}[] };

export async function call<T>(workspace: string, action: string, fields: Fields = {}): Promise<Reply<T>> {
  const response = await fetch('/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, workspace, ...fields }),
  });
  if (!response.ok) throw new Error('Die lokale Testkonsole ist nicht erreichbar.');
  return await response.json() as Reply<T>;
}

export function button(label:string, action:string, fields: Fields) {
  return {label,action,fields};
}

export function metrics(source: string): Row[] {
  const grouped = new Map<string, Record<string,number>>();
  for (const match of source.matchAll(/^spitzli_queue_([a-z_]+)\{queue="([a-z_]+)"\} ([\d.]+)$/gm)) {
    const [, metric, queue, value] = match;
    const values = grouped.get(queue) ?? {};
    values[metric] = Number(value);
    grouped.set(queue, values);
  }
  const titles:Record<string,string> = { provisioning: 'Provisionierung', build: 'Builds', github_report: 'GitHub-Reports' };
  return Array.from(grouped, ([queue,m])=>({
    title:titles[queue] ?? queue,
    detail:`${m.waiting} wartend · ${m.leased} aktiv · ${m.failed} Fehler · ${m.retried} wiederholt · ältester ${Math.round(m.oldest_waiting_seconds)} s`,
  }));
}
export function phase(state: string) {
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
  } as Record<string,string>)[state] ?? String(state ?? '');
}
