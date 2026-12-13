<script>
	import { onMount } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';

	/** @type {{preview: () => void, disabled: boolean}} */
	let { preview, disabled } = $props();
	const labels = { offline: 'Offline or empty folders', unreadable: 'Unreadable', missing: 'Missing originals', empty: 'Zero bytes', mismatch: 'SHA-256 mismatch', changed: 'Metadata changed', unverified: 'Unverified' };
	const keys = /** @type {(keyof typeof labels)[]} */ (Object.keys(labels));
	/** @typedef {Record<keyof typeof labels, string[]> & {completedAt: number, total: number, verified: number, trigger: string, verify: boolean}} Report */
	/** @typedef {{running: boolean, phase: string, state: string, done: number, total: number, schedule: {days: number, verify: boolean, next: number | null}, report?: Report}} Status */
	let status = $state(/** @type {Status | null} */ (null));
	let report = $derived(status?.report);
	let days = $state(0), verify = $state(false), busy = $state(false), message = $state('');
	let revision = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;

	function clear() {
		revision++;
		clearTimeout(timer);
		status = null;
		busy = false;
		verify = false;
		days = 0;
		message = 'Unlock Vault to see integrity checks.';
	}

	async function update(action = '') {
		const current = ++revision;
		clearTimeout(timer);
		busy = Boolean(action);
		message = '';
		try {
			/** @type {Status} */
			const data = await requestJson('/api/media/integrity' + action, action ? {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days, verify })
			} : {});
			if (current !== revision) return;
			if (!status) {
				days = data.schedule.days;
				verify = data.schedule.verify;
			}
			status = data;
			if (data.running) timer = setTimeout(() => void update(), 1000);
		} catch (error) {
			if (current !== revision) return;
			clear();
			const detail = /** @type {Error} */ (error).message;
			if (!/unlock vault/i.test(detail)) message = detail;
		} finally {
			if (current === revision) busy = false;
		}
	}

	onMount(() => {
		window.addEventListener('rollcall-vault-locked', clear);
		void update();
		return () => {
			window.removeEventListener('rollcall-vault-locked', clear);
			clear();
		};
	});
</script>

<section class="maintenance-tools" aria-label="Media integrity">
	<h2>Media integrity</h2>
	<p>Check originals without changing them. SHA-256 verification reads files with a recorded Vault hash. Other files receive metadata checks only.</p>
	<div class="controls">
		{#if status}
			<label><input type="checkbox" bind:checked={verify} /> Verify SHA-256</label>
			{#if status.running}
				<button disabled={busy} onclick={() => update('/cancel')}>Cancel check</button>
			{:else}
				<button disabled={busy} onclick={() => update('/scan')}>Check now</button>
			{/if}
			<select aria-label="Integrity schedule" bind:value={days}>
				<option value={0}>Off</option>
				<option value={1}>Daily</option>
				<option value={7}>Weekly</option>
			</select>
			<button disabled={busy} onclick={() => update('/schedule')}>Save schedule</button>
		{/if}
		<button disabled={busy} onclick={() => update()}>Refresh checks</button>
	</div>
	<div aria-live="polite">
		{#if message}<p>{message}</p>{/if}
		{#if status}
			{#if status.schedule.next}
				<p>Next {status.schedule.verify ? 'SHA-256' : 'metadata'} check {new Date(status.schedule.next).toLocaleString()}</p>
			{:else}<p>Schedule off</p>{/if}
			{#if status.running}
				<p>{status.phase === 'listing' ? `Found ${status.total} files` : `Checked ${status.done} of ${status.total} files`}</p>
			{:else if status.state === 'failed' || status.state === 'cancelled'}
				<p>Check {status.state}. Previous report retained.</p>
			{/if}
		{/if}
	</div>
	{#if report}
		<p>Last {report.trigger} check · {new Date(report.completedAt).toLocaleString()} · {report.total} files · {report.verify ? report.verified + ' SHA-256 verified' : 'metadata only'}</p>
		{#each keys as key}
			{@const files = report[key]}
			{#if files.length}
				<details>
					<summary>{labels[key]} ({files.length})</summary>
					{#each files.slice(0, 100) as file}<p>{file}</p>{/each}
					{#if files.length > 100}Showing the first 100 entries.{/if}
				</details>
			{/if}
		{/each}
		{#if report.offline.length || report.unreadable.length}
			<p>Verify storage and permissions before reconciliation.</p>
		{:else if report.missing.length}
			<button {disabled} onclick={preview}>Preview reconciliation</button>
		{/if}
	{/if}
</section>

<style>
	.controls { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; }
	summary { cursor: pointer; }
	details p { overflow-wrap: anywhere; }
</style>
