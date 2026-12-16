<script lang="ts">
	import { Button, Field, Tab, StatusBadge, Avatar } from '@spitzli/ui/svelte';
</script>

<div class="catalog">
	<section>
		<h2>Button</h2>
		<div class="flex flex-wrap gap-4">
			<Button>Button</Button><Button variant="secondary">Button</Button><Button variant="ghost">
				Button
			</Button>
		</div>
	</section>
	<section>
		<h2>Field</h2>
		<div class="grid gap-4">
			<Field label="Label" value="Value" />
			<Field label="Label" placeholder="Value" />
			<Field
				label="Label"
				value="value"
				options={[
					{ value: 'value', label: 'Value' },
					{ value: 'other', label: 'Other' }
				]}
			/>
		</div>
	</section>
	<section>
		<h2>Tab</h2>
		<nav aria-label="Project" class="flex items-start gap-6">
			<Tab href="#overview">Overview</Tab><Tab active href="#current">Overview</Tab>
		</nav>
	</section>
	<section>
		<h2>Status badge</h2>
		<div class="flex flex-wrap gap-3">
			<StatusBadge status="live" /><StatusBadge status="building" /><StatusBadge status="failed" />
		</div>
	</section>
	<section>
		<h2>Avatar</h2>
		<Avatar initials="TW" name="Taylor West" />
	</section>
</div>

<style>
	.catalog {
		display: grid;
		gap: 40px;
		width: min(100%, 432px);
	}
	h2 {
		font: var(--sz-section);
		margin-bottom: 16px;
	}
	section > :is(div, nav) {
		padding: 16px;
	}
</style>
