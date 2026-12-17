<script lang="ts">
	import {
		Avatar,
		Button,
		Icon,
		Field,
		ProjectList,
		SidebarItem,
		UsageMeter,
		AlertRow,
		type IconProps,
		type ProjectSummary
	} from '@spitzli/ui';
	import { tick } from 'svelte';
	import { links, projects, workspaces } from './fixtures';
	let {
		initial = 'Overview',
		scenario = 'default'
	}: {
		initial?: 'Overview' | 'Projects';
		scenario?: 'default' | 'limits' | 'empty' | 'clear' | 'loading';
	} = $props();
	const uid = $props.id();
	let workspace = $state('Acme Studio');
	let page = $state<string>('');
	let current = $derived(page || initial);
	let expanded = $state(false);
	let created = $state<Record<string, ProjectSummary[]>>({});
	let rows = $derived([
		...(created[workspace] ?? []),
		...(scenario === 'empty' || workspace === workspaces[2].name
			? []
			: workspace === workspaces[1].name
				? projects.slice(4)
				: projects)
	]);
	let alerts = $derived(
		scenario === 'clear' || workspace !== workspaces[0].name
			? []
			: [
					...(scenario === 'limits'
						? [
								{
									title: 'App limit reached',
									detail: '12 of 12 apps on Starter',
									tone: 'danger' as const
								}
							]
						: []),
					{
						title: 'site failed to build',
						detail: 'Marketing · 3 hours ago',
						tone: 'danger' as const
					},
					{
						title: 'acme.dev isn’t verified',
						detail: 'Add the TXT record to your DNS',
						tone: 'warning' as const
					}
				]
	);
	const accountLinks: [string, IconProps['name']][] = [
		['Profile', 'profile'],
		['Security', 'security'],
		['Preferences', 'preferences'],
		['Documentation', 'docs'],
		['Report an issue', 'flag'],
		['Sign out', 'logout']
	];
	let dialog: HTMLDialogElement;
	let switcher: HTMLDivElement;
	let account: HTMLDivElement;
	let action = $state('');
	let text = $state('');
	let query = $state('');
	let search = $derived(
		[...links, ...rows.map((row) => ({ label: row.name, icon: 'app' as const }))].filter((item) =>
			item.label.toLowerCase().includes(text.toLowerCase())
		)
	);
	function open(title: string) {
		switcher.hidePopover();
		account.hidePopover();
		text = '';
		action = title;
		void tick().then(() => {
			if (!dialog.open) dialog.showModal();
			dialog.querySelector('input')?.focus();
		});
	}
	function navigate(label: string) {
		expanded = false;
		dialog.close();
		if (label === 'Projects' || label === 'Overview') {
			page = label;
			return;
		}
		open(label);
	}
	function create() {
		const name = text.trim();
		if (!name) return;
		created[workspace] = [
			{
				name,
				href: '#new-' + String(rows.length),
				apps: 0,
				databases: 0,
				status: 'idle',
				lastBuild: 'No builds yet'
			},
			...(created[workspace] ?? [])
		];
		dialog.close();
	}
	function shortcut(event: KeyboardEvent) {
		if (dialog.open && action === 'Search') {
			const results = Array.from(dialog.querySelectorAll<HTMLButtonElement>('.result'));
			const index = results.findIndex((item) => item === document.activeElement);
			if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
				event.preventDefault();
				results[0]?.click();
			}
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const next = index + (event.key === 'ArrowDown' ? 1 : -1);
				if (next < 0) dialog.querySelector('input')?.focus();
				else results[next]?.focus();
			}
			return;
		}
		if (!dialog.open && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
			event.preventDefault();
			open('Search');
		}
	}
</script>

<svelte:window onkeydown={shortcut} />
<div class="shell">
	<aside class:expanded>
		<div class="brand">
			<Icon name="mark" /><span aria-hidden="true">/</span>
			<button
				popovertarget={uid + '-workspace'}
				onclick={() => (query = '')}
				aria-label={'Switch workspace, ' + workspace}
			>
				<b aria-hidden="true" data-initial={workspace[0]}></b>{workspace}<Icon name="switch" />
			</button>
			<button class="mobile" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
				Menu
			</button>
		</div>
		<div class="popup switcher" bind:this={switcher} id={uid + '-workspace'} popover="auto">
			<label>
				<Icon name="search" /><input
					type="search"
					aria-label="Find a workspace"
					placeholder="Find a workspace"
					bind:value={query}
				/>
			</label>
			<hr />
			<small>Workspaces</small>
			{#each workspaces.filter((w) => w.name
					.toLowerCase()
					.includes(query.toLowerCase())) as item (item.name)}
				<button
					aria-pressed={workspace === item.name}
					onclick={() => {
						workspace = item.name;
						switcher.hidePopover();
						navigate('Overview');
					}}
				>
					<b>{item.name[0]}</b>{item.name}
					{#if workspace === item.name}<Icon name="check" />{:else}<span>{item.role}</span>{/if}
				</button>
			{:else}<p>No workspaces found</p>{/each}
			<hr />
			<button onclick={() => open('All workspaces')}>
				<Icon name="workspaces" />All workspaces
			</button>
			<button onclick={() => open('Create workspace')}>
				<Icon name="create" />Create workspace
			</button>
		</div>
		<button class="search" onclick={() => open('Search')}>
			<Icon name="search" />Search<kbd><Icon name="command" /> K</kbd>
		</button>
		<nav aria-label="Workspace navigation">
			{#each links as item, index (item.href)}
				{#if index === 4}<small>Workspace</small>{/if}
				<SidebarItem
					{...item}
					active={current === item.label}
					onclick={(event) => {
						event.preventDefault();
						navigate(item.label);
					}}
				/>
			{/each}
		</nav>
		<button class="account" popovertarget={uid + '-account'}>
			<Avatar initials="TW" name="Taylor Ward" />
			<span>Taylor Ward<small>taylor@acme.dev</small></span><Icon name="switch" />
		</button>
		<div class="popup user" id={uid + '-account'} bind:this={account} popover="auto">
			{#each accountLinks as [label, icon], index (label)}
				{#if index === 3 || index === 5}<hr />{/if}
				<button onclick={() => open(label)}>
					<Icon name={icon} />{label}{#if index === 3 || index === 4}<Icon name="external" />{/if}
				</button>
			{/each}
			<hr />
			<footer>v0.1.0-alpha.5<Icon name="github" /></footer>
		</div>
	</aside>
	<main>
		<header>
			{#if current === 'Overview'}<b aria-hidden="true">{workspace[0]}</b>{/if}
			<h1>{current === 'Overview' ? workspace : 'Projects'}</h1>
			{#if rows.length && scenario !== 'loading'}<Button onclick={() => open('New project')}>
					<Icon name="plus" />New project
				</Button>{/if}
		</header>
		{#if current === 'Overview' && rows.length}
			<div class="columns">
				<div class="side">
					{#if alerts.length}
						<section>
							<h2>Alerts<span>{alerts.length}</span></h2>
							<div class="sz-panel">
								{#each alerts as alert (alert.title)}
									<AlertRow
										{...alert}
										href="#alert"
										onclick={(event) => {
											event.preventDefault();
											open(alert.title);
										}}
									/>
								{/each}
							</div>
						</section>
					{/if}
					<section>
						<h2>Usage<button onclick={() => open('Usage')}>Details</button></h2>
						<div class="sz-panel meters">
							<UsageMeter
								label="Applications"
								value={scenario === 'limits' ? 12 : rows.reduce((sum, row) => sum + row.apps, 0)}
								limit={12}
								tone={scenario === 'limits' ? 'danger' : 'normal'}
							/>
							<UsageMeter
								label="Memory"
								value={scenario === 'limits' ? 3.4 : 1.5}
								limit={4}
								unit="GiB"
								tone={scenario === 'limits' ? 'warning' : 'normal'}
							/>
							<UsageMeter
								label="CPU"
								value={scenario === 'limits' ? 1.25 : 0.75}
								limit={2}
								unit="CPU"
							/>
							<UsageMeter
								label="Storage"
								value={scenario === 'limits' ? 9 : 4}
								limit={20}
								unit="GB"
							/>
						</div>
					</section>
				</div>
				<section>
					<h2>
						Projects<button onclick={() => navigate('Projects')}>View all {rows.length}</button>
					</h2>
					<ProjectList
						projects={rows.slice(0, 4)}
						searchable={false}
						loading={scenario === 'loading'}
						onselect={(p) => open(p.name)}
					/>
				</section>
			</div>
		{:else}
			<ProjectList
				projects={rows}
				loading={scenario === 'loading'}
				onselect={(p) => open(p.name)}
				oncreate={() => open('New project')}
				onguide={() => open('Read the guide')}
			/>
		{/if}
	</main>
	<dialog bind:this={dialog} aria-label={action}>
		{#if action === 'Search'}
			<div class="search-input">
				<Icon name="search" /><input
					type="search"
					aria-label="Find a page or project"
					bind:value={text}
					placeholder="Search pages and projects"
				/><button onclick={() => dialog.close()}>esc</button>
			</div>
			<hr />
			{#each search as item (item)}
				<button class="result" onclick={() => navigate(item.label)}>
					<Icon name={item.icon} />{item.label}
				</button>
			{:else}<p>No results</p>{/each}
		{:else if action === 'New project'}
			<form
				onsubmit={(event) => {
					event.preventDefault();
					create();
				}}
			>
				<h1>New project</h1>
				<Field label="Project name" required bind:value={text} />
				<div class="actions">
					<Button variant="secondary" onclick={() => dialog.close()}>Cancel</Button><Button
						type="submit"
						disabled={!text.trim()}
					>
						Create project
					</Button>
				</div>
			</form>
		{:else}
			<div class="detail">
				<h1>{action}</h1>
				<p>
					{rows.find((p) => p.name === action)?.address ??
						alerts.find((a) => a.title === action)?.detail ??
						'This action is outside the workspace demo.'}
				</p>
				<Button variant="secondary" onclick={() => dialog.close()}>Close</Button>
			</div>
		{/if}
	</dialog>
</div>

<style>
	b[data-initial]::before {
		content: attr(data-initial);
	}
	dialog:has(.result) {
		width: 640px;
	}
	.result {
		min-height: 46px;
		padding: 8px 12px;
	}
	.result:focus-visible {
		background: var(--sz-surface);
	}
	dialog .search-input {
		font: var(--sz-body);
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 12px;
		color: var(--sz-text-muted);
	}
	dialog .search-input button {
		border: 1px solid var(--sz-border);
		padding: 2px 6px;
		font: var(--sz-caption);
	}

	.shell {
		display: grid;
		grid-template-columns: 240px minmax(0, 1fr);
		background: var(--sz-canvas);
		color: var(--sz-text);
		min-height: 100dvh;
		padding: 12px 12px 12px 0;
		font: var(--sz-small);
	}
	aside {
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 10px 12px;
	}
	button {
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 10px;
		border-radius: 8px;
		text-align: left;
	}
	button:hover {
		background: var(--sz-surface);
		color: var(--sz-text);
	}
	button:focus-visible,
	label:focus-within {
		outline: 2px solid var(--sz-teal-700);
		outline-offset: 1px;
	}
	.brand,
	header,
	h2,
	label,
	footer,
	kbd,
	.actions {
		display: flex;
		align-items: center;
	}
	.brand {
		gap: 8px;
		height: 36px;
		padding: 0 4px 0 10px;
	}
	.brand > span {
		color: var(--sz-border);
	}
	.brand button {
		flex: 1;
		padding: 3px 8px 3px 6px;
		gap: 7px;
		font: var(--sz-small-strong);
	}
	b {
		display: grid;
		place-items: center;
		background: var(--sz-ink);
		color: var(--sz-on-ink);
		border-radius: 4px;
		width: 18px;
		height: 18px;
		font: var(--sz-caption);
		flex: none;
	}
	.brand button :global(.sz-icon),
	.account > :global(.sz-icon),
	.popup button span:last-child,
	footer :global(.sz-icon),
	kbd {
		margin-left: auto;
		color: var(--sz-text-muted);
	}
	.mobile {
		display: none;
	}
	.search {
		height: 30px;
		padding: 0 5px 0 10px;
		margin: 6px 0 14px;
		gap: 8px;
		border: 1px solid var(--sz-border);
		background: var(--sz-bg);
		color: var(--sz-text-muted);
	}
	kbd {
		gap: 3px;
		padding: 2px 6px;
		background: var(--sz-surface);
		border: 1px solid var(--sz-border);
		border-radius: 5px;
		font: var(--sz-caption);
	}
	nav {
		display: grid;
		gap: 2px;
	}
	small {
		display: block;
		color: var(--sz-text-muted);
		font: var(--sz-small);
		padding: 10px 10px 5px;
	}
	nav small {
		margin-top: 4px;
	}
	.account {
		margin-top: auto;
		height: 44px;
		padding: 0 8px 0 6px;
		font: var(--sz-small-strong);
	}
	.account :global(.sz-avatar) {
		width: 28px;
		height: 28px;
	}
	.account small {
		padding: 0;
		font: var(--sz-caption);
	}
	.popup,
	dialog {
		background: var(--sz-bg);
		color: var(--sz-text);
		border: 1px solid var(--sz-border);
		padding: 6px;
		border-radius: 12px;
		box-shadow: 0 12px 32px #1a1a201f;
		max-width: calc(100vw - 24px);
	}
	.popup {
		margin: 0;
		inset: auto;
		left: 12px;
		max-height: calc(100dvh - 84px);
	}
	.switcher {
		top: 62px;
		width: 280px;
	}
	.user {
		bottom: 68px;
		width: 216px;
	}
	.popup button,
	.result {
		width: 100%;
		padding: 7px 10px;
		min-height: 32px;
	}
	.popup button :global(.sz-icon),
	.result :global(.sz-icon) {
		color: var(--sz-text-muted);
	}
	.popup button[aria-pressed='true'] {
		background: var(--sz-surface);
	}
	.popup button :global([data-icon='check']) {
		color: var(--sz-teal-700);
	}
	.popup b {
		width: 20px;
		height: 20px;
	}
	.popup button:nth-of-type(2) b {
		background: var(--sz-teal-700);
		color: var(--sz-bg);
	}
	.popup button:nth-of-type(3) b {
		background: var(--sz-border);
		color: var(--sz-text);
	}
	label,
	footer,
	dialog p,
	.popup p {
		padding: 9px 10px;
		color: var(--sz-text-muted);
		gap: 8px;
	}
	input {
		flex: 1;
		min-width: 0;
		outline: none;
		color: var(--sz-text);
	}
	input::placeholder {
		color: var(--sz-text-muted);
	}
	hr {
		border-color: var(--sz-border);
		margin: 4px 0;
	}
	footer {
		font: var(--sz-mono);
	}
	main {
		padding: 40px 40px 48px;
		background: var(--sz-bg);
		border-radius: 12px;
		border: 1px solid var(--sz-border);
		min-width: 0;
	}
	header {
		gap: 14px;
		flex-wrap: wrap;
		margin-bottom: 32px;
	}
	header b {
		width: 40px;
		height: 40px;
		font: var(--sz-section);
		border-radius: 10px;
	}
	h1 {
		font: var(--sz-title);
	}
	header h1 {
		margin-right: auto;
		overflow-wrap: anywhere;
	}
	.columns {
		display: grid;
		grid-template-columns: 340px minmax(0, 1fr);
		gap: 24px;
	}
	.side {
		display: grid;
		align-content: start;
		gap: 20px;
	}
	section,
	.side {
		min-width: 0;
	}
	h2 {
		justify-content: space-between;
		font: var(--sz-small-strong);
		padding: 0 2px;
		margin-bottom: 10px;
	}
	h2 span {
		background: var(--sz-danger-50);
		color: var(--sz-danger);
		font: var(--sz-caption);
		border-radius: 999px;
		padding: 1px 7px;
	}
	h2 button {
		font: var(--sz-small);
		color: var(--sz-text-muted);
	}
	.meters {
		display: grid;
		gap: 16px;
		padding: 16px 18px 18px;
	}
	dialog {
		margin: auto;
		width: 480px;
		max-height: 85dvh;
	}
	dialog::backdrop {
		background: #09090b80;
	}
	form,
	.detail {
		display: grid;
		gap: 20px;
		padding: 24px;
	}
	.detail p {
		padding: 0;
	}
	.actions {
		justify-content: end;
		gap: 8px;
	}
	@media (max-width: 1120px) {
		.columns {
			display: flex;
			flex-direction: column;
		}
		.side {
			grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
		}
	}
	@media (max-width: 780px) {
		.shell {
			grid-template-columns: 100%;
			grid-template-rows: auto 1fr;
			padding: 0 10px 10px;
		}
		aside {
			padding: 8px 0;
		}
		.brand .mobile {
			display: block;
			flex: none;
		}
		aside:not(.expanded) > :is(nav, .account, .search) {
			display: none;
		}
		main {
			padding: 20px 14px;
		}
		.user {
			top: 54px;
			bottom: auto;
		}
		.account {
			margin: 8px 0;
		}
	}
</style>
