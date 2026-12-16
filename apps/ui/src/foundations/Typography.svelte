<script lang="ts">
	const scale = [
		['Display/Title', 'title', 'Stack Sans Headline SemiBold · 22/28'],
		['Display/Section', 'section', 'Stack Sans Headline SemiBold · 15/22'],
		['UI/Body strong', 'body-strong', 'Stack Sans Text Medium · 13/20'],
		['UI/Body', 'body', 'Stack Sans Text Regular · 13/20'],
		['UI/Small strong', 'small-strong', 'Stack Sans Text Medium · 12/16'],
		['UI/Small', 'small', 'Stack Sans Text Regular · 12/16'],
		['UI/Caption', 'caption', 'Stack Sans Text Regular · 11/14'],
		['Code/Mono', 'mono', 'Geist Mono Regular · 12/16']
	] as const;
	const families = [
		['Stack Sans Headline', 'Titles and section headings', 'title'],
		['Stack Sans Text', 'Interface, body and labels', 'body'],
		['Geist Mono', 'Code, IDs, versions and values', 'mono']
	] as const;
</script>

<h1>Typography</h1>
<p>
	Stack Sans for headings and interface, Geist Mono for code and values. Notch stays reserved for
	the logo.
</p>
<div class="families">
	{#each families as [name, usage, token] (name)}
		<section>
			<div style:font={'var(--sz-' + token + ')'}><span>Aa</span></div>
			<h2>{name}</h2>
			<p>{usage}</p>
		</section>
	{/each}
</div>
<div class="scale">
	{#each scale as [name, token, detail] (name)}
		<div class="row">
			<strong>{name}</strong>
			<div style:font={'var(--sz-' + token + ')'}>
				{token === 'mono' ? 'spitzli deploy --project shop' : 'Ship your app in minutes'}
			</div>
			<code>{detail}</code>
		</div>
	{/each}
</div>

<style>
	h1 {
		font: var(--sz-section);
		margin-bottom: 16px;
	}
	p,
	code {
		color: var(--sz-text-muted);
		font: var(--sz-small);
	}
	.families,
	.scale {
		max-width: 1488px;
		margin-top: 16px;
	}
	.families {
		display: grid;
		gap: 24px;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr));
	}
	section,
	.scale {
		border: 1px solid var(--sz-border);
		border-radius: 12px;
	}
	section {
		background: var(--sz-surface);
		padding: 20px;
	}
	span {
		font-size: 48px;
		line-height: 60px;
	}
	h2 {
		font: var(--sz-body-strong);
		margin: 16px 0 6px;
	}
	.row {
		display: grid;
		align-items: center;
		padding: 16px 24px;
		gap: 12px;
		grid-template-columns: 192px 1fr auto;
	}
	.row + .row {
		border-top: 1px solid var(--sz-border);
	}
	strong {
		font: var(--sz-small-strong);
	}
	code {
		font: var(--sz-mono);
	}
	@media (max-width: 850px) {
		.row {
			grid-template-columns: 1fr;
			padding: 16px;
		}
	}
</style>
