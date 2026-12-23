<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import Navigation from '../lib/Navigation.svelte';
  import {
    connect,
    invoke,
    json,
    listProfiles,
    methods,
    selectedMethod,
    snippet,
    title,
    type State,
  } from '../../../../tools/plugin-dev/panel.js';
  import { live, type Draft } from '../../../../tools/plugin-dev/live.js';
  import de from '../../../../tools/plugin-dev/de.json';
  let { draft, dispose = () => {} }: { draft?: Draft; dispose?: () => void } = $props();
  const saved = untrack(() => draft);
  const url = typeof location === 'undefined' ? undefined : new URL(location.href);
  const german = url?.searchParams.get('lang') === 'de';
  const tr = (s: keyof typeof de) => (german ? de[s] : s);
  const wanted = url?.searchParams.get('plugin');
  const prefix = wanted && /^[a-z0-9-]+$/.test(wanted) ? '/p/' + wanted : '';
  const base = (url?.origin ?? '') + prefix;
  const transport = url ? connect(base) : undefined;
  const watching = typeof document !== 'undefined' && document.body.hasAttribute('data-watch');
  const lab = typeof document === 'undefined' ? undefined : document.body.dataset.ui;
  const phases = {
    ready: tr('Watching for changes'),
    building: tr('Building changes…'),
    offline: tr('Reconnecting…'),
    error: tr('Build failed. Previous version active. Check the terminal.'),
  };
  let phase = $state<keyof typeof phases>('ready');
  let info = $state.raw<State>();
  let events = $state.raw<State['events']>([]);
  let search = $state(saved?.search ?? '');
  let scenario = $state('');
  let method = $state(saved?.method ?? url?.searchParams.get('method') ?? '');
  let input = $state(saved?.input ?? '');
  let target = $state(saved?.target ?? 'Connect-Web');
  let expanded = $state(saved?.expanded ?? false);
  let profiles = $state.raw<Awaited<ReturnType<typeof listProfiles>>>([]);
  let status = $state('');
  let loading = $state(true);
  let submitting = $state(false);
  let result = $state(tr('Run a request to inspect its response.'));
  let failed = $state(false);
  let timing = $state('');
  let editor: HTMLTextAreaElement;
  let code: HTMLPreElement;
  let copied = $state(false);
  const active = $derived(info?.entries.find((e) => e.id === info?.key));
  const options = $derived(info ? methods(info) : []);
  const selected = $derived(options.find((o) => o.name === method));
  const generated = $derived(
    selected && info ? snippet(selected, input, base, info, target === 'Node.js') : '',
  );
  const metadata = $derived(
    active
      ? [
          active.sdk ? '@spitzli/' + active.id : tr('Local adapter'),
          active.tag,
          active.commit.slice(0, 8),
          active.kind === 'action' && active.sdk ? tr('Separate contract fixture') : '',
          active.workflow === 'tag-gated' ? tr('Existing tag workflow') : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : '',
  );
  const showProfiles = $derived(active?.id === 'hetzner' && info?.scope.kind !== 'account');
  let revision = 0;
  let request: AbortController | undefined;
  let catalog: AbortController | undefined;
  let pending: AbortController | undefined;
  const lifetime = new AbortController();

  function clearResponse() {
    request?.abort();
    submitting = false;
    timing = '';
    result = tr('Run a request to inspect its response.');
    failed = false;
    copied = false;
    editor?.setCustomValidity('');
  }

  function choose(name: string) {
    if (!url) return;
    method = name;
    input = json(selected?.sample ?? {});
    clearResponse();
    url.searchParams.set('method', name);
    history.replaceState(null, '', url);
  }

  async function refresh() {
    if (!transport) return;
    catalog?.abort();
    const { signal } = (catalog = new AbortController());
    profiles = [];
    status = tr('Loading profiles…');
    try {
      const data = await listProfiles(transport, signal);
      if (!signal.aborted) {
        profiles = data;
        status = '';
      }
    } catch (error) {
      if (!signal.aborted) status = String(error);
    }
  }

  async function reload(reset = false) {
    pending?.abort();
    catalog?.abort();
    clearResponse();
    loading = true;
    ++revision;
    const { signal } = (pending = new AbortController());
    status = reset ? tr('Resetting sandbox…') : '';
    try {
      const response = await fetch(
        prefix + '/__sandbox' + (reset ? '?scenario=' + encodeURIComponent(scenario) : ''),
        {
          signal,
          ...(reset ? { method: 'POST', headers: { 'X-Sandbox-Action': 'reset' } } : {}),
        },
      );
      if (!response.ok) throw Error(tr('Unable to load sandbox'));
      const next = (await response.json()) as State;
      if (signal.aborted) return;
      const restore = !!info || !!saved;
      info = next;
      events = next.events;
      scenario = next.scenario;
      const op = selectedMethod(next.key, options, method);
      if (!restore || method !== op?.name) input = json(op?.sample ?? {});
      method = op?.name ?? '';
      document.title = title(next.key) + ' · Spitzli';
      status = '';
      if (showProfiles) await refresh();
    } catch (error) {
      if (!signal.aborted) status = String(error);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  async function execute() {
    if (!transport || !selected || submitting || loading) return;
    const { signal } = (request = new AbortController());
    submitting = true;
    const start = performance.now();
    timing = tr('Running…');
    try {
      const value = await invoke(selected, input, prefix, transport, signal);
      if (signal.aborted) return;
      result = json(value);
      failed = false;
      timing = 'OK · ' + Math.round(performance.now() - start) + ' ms';
    } catch (error) {
      if (!signal.aborted) {
        result = String(error);
        failed = true;
        timing = tr('Error');
      }
    } finally {
      if (!signal.aborted) submitting = false;
    }
  }

  async function poll() {
    if (!info || loading || document.hidden) return;
    const current = revision;
    try {
      const response = await fetch(prefix + '/__sandbox?events=1', { signal: lifetime.signal });
      if (!response.ok) throw Error();
      const data = (await response.json()) as Pick<State, 'events'>;
      if (revision === current) events = data.events;
    } catch {
      if (revision === current) events = [];
    }
  }

  function format() {
    try {
      input = json(JSON.parse(input));
      editor.setCustomValidity('');
      copied = false;
    } catch (error) {
      editor.setCustomValidity(String(error));
      editor.reportValidity();
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(generated);
      copied = true;
    } catch {
      window.getSelection()?.selectAllChildren(code);
    }
  }

  onMount(() => {
    document.documentElement.lang = german ? 'de' : 'en';
    const stop = live(
      prefix,
      () => ({
        method,
        input,
        target,
        search,
        focus: document.activeElement === editor,
        expanded,
        scroll: window.scrollY,
      }),
      dispose,
      () => void reload(),
      (next) => (phase = next),
    );
    void reload().then(async () => {
      if (!saved || lifetime.signal.aborted) return;
      await tick();
      if (saved.focus) editor.focus({ preventScroll: true });
      window.scrollTo(0, saved.scroll);
    });
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      void poll().finally(() => (polling = false));
    }, 1500);
    return () => {
      clearInterval(timer);
      stop?.();
      ++revision;
      lifetime.abort();
      pending?.abort();
      request?.abort();
      catalog?.abort();
    };
  });
</script>

<Navigation state={info} bind:search {tr} disabled={!info} />
<main>
  <header>
    <h1 id="title">{active ? title(active.id) : 'Spitzli'}</h1>
    <span id="mode">
      {info
        ? [info.mode, tr('Local fixtures'), info.scope.kind, info.scope.id].filter(Boolean).join(' · ')
        : ''}
    </span>
  </header>
  <div class="line" id="live" hidden={!watching} data-phase={phase}>
    <span id="watch-state" role="status">{phases[phase]}</span>
    {#if lab}<a id="lab-link" href={lab} target="_blank" rel="noreferrer">{tr('Open UI lab')}</a>{/if}
  </div>
  <p id="meta">{metadata}</p>
  {#if active?.repo}
    <details id="release">
      <summary>{tr('Release plan')}</summary>
      <p id="plan" class="hint">
        {[
          active.release
            ? tr('Local release files prepared') + ' · v' + active.release.version
            : tr('No local release plan for this revision'),
          active.workflow === 'tag-gated'
            ? tr('Existing tag workflow retained')
            : tr('Source release via release-please'),
          active.release?.lockfileReview ? tr('The repository flags its dependency lock for review.') : '',
          tr('Publishing is disabled here.'),
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    </details>
  {/if}
  <article id="options" hidden={!info}>
    <form
      onsubmit={(event) => {
        event.preventDefault();
        void reload(true);
      }}
    >
      <label for="scenario">{tr('Scenario')}</label>
      <select id="scenario" bind:value={scenario} disabled={loading}>
        {#each info?.scenarios ?? [] as name}<option value={name}>{name}</option>{/each}
      </select>
      <button disabled={loading}>{tr('Reset with scenario')}</button>
    </form>
    <p class="hint" id="formhint">{tr('Reset clears all unsaved fixture changes.')}</p>
    <div id="endpoint">
      <code id="origin">{active?.sdk ? 'Connect' : 'HTTP'} {base}</code><code id="grpc">
        {info?.grpc ? 'gRPC  ' + info.grpc : ''}
      </code>
    </div>
  </article>
  {#if showProfiles}
    <article id="profiles">
      <div class="line">
        <h2>{tr('VM profiles')}</h2>
        <button id="refresh" disabled={loading} onclick={refresh}>{tr('Refresh profiles')}</button>
      </div>
      <ul id="catalog">
        {#each profiles as p}
          <li>
            <strong>{p.name} · {p.serverType}</strong><small>
              {p.location} · {p.cores} vCPU · {p.memoryGb} GB RAM · {p.diskGb} GB
            </small>
            {#if p.monthlyPriceEur}<b>{p.monthlyPriceEur} EUR</b>{/if}
          </li>
        {/each}
      </ul>
    </article>
  {/if}
  <p id="status" role="status">
    {status}
    {#if !info && !loading}<a href="/">{tr('Back to plugins')}</a>{/if}
  </p>
  <article id="workbench-panel" hidden={!info}>
    <div class="actions">
      <label for="method">{tr('Operation')}</label>
      <select
        id="method"
        value={method}
        onchange={(event) => choose(event.currentTarget.value)}
        disabled={loading}
      >
        {#each options as op}<option value={op.name}>{op.rpc ? 'RPC · ' : ''}{op.name}</option>{/each}
      </select>
      <button id="run" class="primary" onclick={execute} disabled={loading || submitting || !selected}>
        {tr('Run request')}
      </button>
    </div>
    <div id="workbench">
      <div>
        <div class="line">
          <label id="request-label" for="input">{tr('Request')}</label>
          <div class="request-tools">
            <button id="format" onclick={format}>{tr('Format JSON')}</button><button
              id="sample"
              disabled={loading || !selected}
              onclick={() => choose(method)}
            >
              {tr('Load example')}
            </button>
          </div>
        </div>
        <textarea
          id="input"
          bind:this={editor}
          bind:value={input}
          spellcheck="false"
          autocomplete="off"
          oninput={() => {
            editor.setCustomValidity('');
            copied = false;
          }}
          onkeydown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.repeat) {
              event.preventDefault();
              void execute();
            }
          }}></textarea>
        <small>{tr('Run with Ctrl or Cmd + Enter')}</small>
      </div>
      <div>
        <div class="line">
          <strong id="result-label">{tr('Response')}</strong><small id="timing" role="status">{timing}</small>
        </div>
        <pre id="result" data-error={failed ? '' : undefined} aria-labelledby="result-label">{result}</pre>
      </div>
    </div>
    <p class="hint">{tr('Use test data only. No provider credentials are needed.')}</p>
    <details id="example" bind:open={expanded}>
      <summary>{tr('Client example')}</summary>
      <div class="line">
        <select
          id="target"
          aria-label="Client"
          bind:value={target}
          hidden={!selected?.rpc}
          onchange={() => (copied = false)}
        >
          <option>Connect-Web</option><option>Node.js</option>
        </select>
        <button id="copy" onclick={copy}>{copied ? tr('Copied') : tr('Copy code')}</button>
      </div>
      <pre id="snippet" bind:this={code}>{generated}</pre>
    </details>
  </article>
  <article>
    <h2>{tr('Recent calls')}</h2>
    <ul id="calls">
      {#each events.slice(-8).reverse() as event}
        <li>
          <code>{event.method}</code><small>
            {event.code ? tr('Error') + ' ' + event.code : 'OK'} · {event.durationMs} ms
          </small>
        </li>
      {:else}<li>{tr('No calls yet')}</li>{/each}
    </ul>
  </article>
</main>
