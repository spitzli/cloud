<script lang="ts">
  import { onMount } from 'svelte';
  import { Code, ConnectError } from '@connectrpc/connect';
  import { createConnectTransport } from '@connectrpc/connect-web';
  import { createPluginContext } from '@spitzli/plugin';
  import { PowerAction, VirtualMachines, VmState, type VmObservation, type Profile } from '@spitzli/hetzner';
  import { PluginButton } from '@spitzli/ui';

  const configured = import.meta.env.DEV ? import.meta.env.VITE_PLUGIN_ORIGIN : undefined;
  const origin = typeof configured === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(configured)
    && Number(configured.split(':')[2]) <= 65535 ? configured : undefined;
  const watching = import.meta.env.DEV && import.meta.env.VITE_PLUGIN_WATCH === '1';
  const installationId = '9007199254740993';
  const baseUrl = origin + '/p/hetzner';
  const vm = origin ? createPluginContext({
    transport: createConnectTransport({ baseUrl }),
    services: [VirtualMachines],
    auth: { subject: '10001', permissions: ['read'] },
    scope: { kind: 'operator' },
  }).client(VirtualMachines) : undefined;

  const labels = {
    [VmState.RUNNING]: 'Running',
    [VmState.STOPPED]: 'Stopped',
    [VmState.PROVISIONING]: 'Provisioning',
    [VmState.ABSENT]: 'Absent',
    [VmState.UNSPECIFIED]: 'Unknown',
  };
  let query = $state<string>(import.meta.hot?.data.filter ?? '');
  let machine = $state.raw<VmObservation>();
  let catalog = $state.raw<Profile[]>([]);
  let pending = $state('Loading VM and profiles…');
  let error = $state('');
  let watch = $state(watching ? 'Connecting' : 'Manual refresh');
  let buildError = $state('');
  let current: AbortController | undefined;
  const filtered = $derived(catalog.filter(p =>
    [p.name, p.serverType, p.location, p.image].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  ));
  const running = $derived(machine?.state === VmState.RUNNING);
  const empty = $derived(machine?.state === VmState.ABSENT);

  function failure(cause: unknown) {
    switch (ConnectError.from(cause).code) {
      case Code.PermissionDenied: return 'Access denied. Check the scenario and scope in the workbench.';
      case Code.ResourceExhausted: return 'Request limit reached. Wait before refreshing.';
      case Code.Unavailable: return 'The simulator is unavailable. Check the workbench scenario or restart the local server.';
      case Code.FailedPrecondition: return 'The VM state changed. Refresh before trying again.';
      case Code.DeadlineExceeded: return 'The request timed out. Refresh to check the current VM state.';
      default: return 'Could not reach the Hetzner fixture. Check the sandbox address and allowed UI origin.';
    }
  }

  async function request(label: string, operation?: (signal: AbortSignal) => Promise<VmObservation>) {
    if (!vm) return;
    current?.abort();
    const controller = current = new AbortController();
    const signal = controller.signal;
    pending = label;
    error = '';
    try {
      if (operation) {
        const updated = await operation(signal);
        if (!signal.aborted) machine = updated;
      } else {
        const [observation, profiles] = await Promise.all([
          vm.observe({ installationId }, { signal, timeoutMs: 12000 }),
          vm.listProfiles({}, { signal, timeoutMs: 12000 }),
        ]);
        if (signal.aborted) return;
        machine = observation;
        catalog = profiles.profiles;
      }
    } catch (cause) {
      if (signal.aborted) return;
      error = failure(cause);
      if (!operation) {
        machine = undefined;
        catalog = [];
      }
    } finally {
      if (!signal.aborted) pending = '';
    }
  }

  function refresh() {
    void request('Loading VM and profiles…');
  }

  function power() {
    if (!vm || pending || !machine) return;
    const action = running ? PowerAction.SHUTDOWN : PowerAction.START;
    void request(running ? 'Stopping VM…' : 'Starting VM…', signal =>
      vm.power({ installationId, action }, { signal, timeoutMs: 12000 }));
  }

  function provision(profile: string) {
    if (!vm || pending || !empty) return;
    void request('Creating test VM…', signal =>
      vm.ensure({ installationId, profile }, { signal, timeoutMs: 12000 }));
  }

  onMount(() => {
    if (!vm) return;
    refresh();
    if (!watching) return () => current?.abort();
    let revision: number | undefined;
    let disconnected = false;
    const events = new EventSource(baseUrl + '/__watch');
    events.onerror = () => {
      disconnected = true;
      watch = 'Waiting for watcher';
    };
    events.onmessage = event => {
      const update = JSON.parse(event.data) as { phase: string; revision: number; kind: string; message: string };
      watch = update.phase === 'building' ? 'Rebuilding…' : update.phase === 'error' ? 'Build failed' : 'Watching';
      buildError = update.phase === 'error' ? update.message : '';
      if (update.phase === 'ready') {
        if (disconnected || (revision !== undefined && revision !== update.revision && update.kind !== 'panel')) refresh();
        disconnected = false;
      }
      revision = update.revision;
    };
    return () => {
      current?.abort();
      events.close();
    };
  });

  if (import.meta.hot) {
    const cache = import.meta.hot.data;
    $effect(() => { cache.filter = query });
  }
</script>

<svelte:head>
  <title>{origin ? 'Hetzner Cloud · Plugin lab' : 'Spitzli Cloud'}</title>
</svelte:head>

{#if origin}
  <section class="lab" aria-labelledby="lab-heading">
    <div class="top">
      <div>
        <div class="context"><span>Plugin lab</span><span aria-hidden="true">/</span><span>Local data</span></div>
        <h1 id="lab-heading" class="spitzli-heading">Hetzner Cloud</h1>
      </div>
      <a href={origin + '/?plugin=hetzner'} target="_blank" rel="noreferrer">Open workbench ↗</a>
    </div>

    <div class="spitzli-card instance">
      <div class="line">
        <h2 class="spitzli-heading">Test VM</h2>
        <PluginButton data-refresh disabled={!!pending} onclick={refresh}>Refresh</PluginButton>
      </div>
      {#if machine}
        <div class="line">
          <div class="identity">
            <svg width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
              <rect x="4" y="7" width="40" height="14" rx="3"/>
              <rect x="4" y="27" width="40" height="14" rx="3"/>
              <path d="M11 14h10m-10 20h10" stroke-linecap="round"/>
              <circle cx="36" cy="14" r="2" fill="currentColor"/>
              <circle cx="36" cy="34" r="2" fill="currentColor"/>
            </svg>
            <div>
              <strong class="status" data-vm-state={labels[machine.state]} aria-live="polite">
                {empty ? 'No VM created' : labels[machine.state]}
              </strong>
              <p>{empty ? 'Choose a profile below to create a test VM.' : [machine.profile, machine.location, machine.publicIpv4].filter(Boolean).join(' · ')}</p>
            </div>
          </div>
          {#if running || machine.state === VmState.STOPPED}
            <PluginButton data-power class="spitzli-button-primary" disabled={!!pending} onclick={power}>
              {running ? 'Stop VM' : 'Start VM'}
            </PluginButton>
          {/if}
        </div>
      {/if}
      {#if pending}<p role="status">{pending}</p>{/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
    </div>

    <div class="line catalog-heading">
      <h2 class="spitzli-heading">VM profiles</h2>
      <div class="search">
        <label for="profile-filter">Filter profiles</label>
        <input id="profile-filter" type="search" placeholder="Name, type, location or image" bind:value={query} />
      </div>
    </div>
    <div class="spitzli-card profiles" aria-busy={!!pending}>
      {#each filtered as profile (profile.name)}
        <div data-profile={profile.name} class="row">
          <div>
            <strong>{profile.name}</strong>
            <p>{profile.serverType} · {profile.location}</p>
          </div>
          <div>
            <span>{profile.cores} vCPU · {profile.memoryGb} GB RAM · {profile.diskGb} GB disk</span>
            <p>{profile.image}</p>
          </div>
          <div class="price">
            {#if profile.monthlyPriceEur}<span>€{profile.monthlyPriceEur} / month</span>{/if}
            {#if empty}
              <PluginButton disabled={!!pending} onclick={() => provision(profile.name)}>Create {profile.name} VM</PluginButton>
            {:else if profile.name === machine?.profile}
              <span class="active">Current profile</span>
            {/if}
          </div>
        </div>
      {:else}
        <div class="placeholder">
          {#if pending}Loading profiles…
          {:else if error && !catalog.length}Profiles unavailable
          {:else if !catalog.length}No profiles configured
          {:else}
            No matching profiles
            <PluginButton onclick={() => { query = '' }}>Clear filter</PluginButton>
          {/if}
        </div>
      {/each}
    </div>
    <footer><span>{watch}</span><code>{baseUrl}</code></footer>
    {#if buildError}<p class="error" role="alert">{buildError}</p>{/if}
  </section>
{:else}
  <h1 class="spitzli-heading">Plugin lab</h1>
  <p class="spitzli-muted">Start the local UI with a loopback sandbox configured to try this example.</p>
{/if}

<style>
  :global(main.spitzli-plugin:has(.lab)){max-width:66rem}
  .lab{min-width:0;font-size:.925rem}
  .top,.context,.line,.identity,footer,.search{display:flex;align-items:center;gap:1rem}
  .top,.line,footer{justify-content:space-between;flex-wrap:wrap}
  .top{margin-block:1rem 1.65rem;align-items:flex-end}
  .context{gap:.65rem;color:var(--spitzli-muted);font-size:.875rem}
  h1,h2,p{margin:0}
  h1{margin-top:.4rem;letter-spacing:-.03em}
  h2{letter-spacing:-.02em}
  a,.active,svg,footer span{color:var(--spitzli-accent)}
  a{text-underline-offset:.25rem;font-weight:600}
  .instance{display:grid;gap:1.5rem}
  .identity{min-width:0}
  svg{flex-shrink:0}
  .status{font-size:1.28rem}
  .status[data-vm-state="Running"]{color:var(--spitzli-accent)}
  p,footer,.search label{color:var(--spitzli-muted)}
  p,code{overflow-wrap:anywhere;min-width:0}
  .error{color:#ffb7a3}
  .catalog-heading{margin:2rem 0 1rem}
  .search{gap:.7rem;max-width:100%;flex-wrap:wrap}
  input{font:inherit;background:var(--spitzli-panel);border:1px solid var(--spitzli-border);border-radius:7px;color:inherit;padding:.6rem .8rem;width:16rem;max-width:100%}
  input::placeholder{color:var(--spitzli-muted)}
  .profiles{padding:0}
  .row{padding:1.1rem 1.5rem;display:grid;grid-template-columns:1fr 2fr 1fr;gap:1rem;align-items:center}
  .row+.row{border-top:1px solid var(--spitzli-border)}
  .row>div{min-width:0;overflow-wrap:anywhere}
  .row strong{font-size:1rem}
  .price{text-align:right;display:grid;justify-items:end;gap:.2rem;font-variant-numeric:tabular-nums}
  .active{font-size:.8rem}
  .placeholder{display:flex;align-items:center;gap:1rem;flex-wrap:wrap;padding:1.3rem}
  footer{margin-top:1.2rem;font-size:.8rem}
  @media(max-width:680px){
    .row{grid-template-columns:1fr auto;gap:.5rem;padding:1rem}
    .row>div:nth-child(2){grid-column:1/-1;grid-row:2;font-size:.85rem}
    .price{max-width:10rem}
    .catalog-heading,.search{align-items:flex-start;flex-direction:column;gap:.5rem}
    .search,input{width:100%}
    .top{margin-top:0}
    .instance{gap:1rem}
  }
</style>
