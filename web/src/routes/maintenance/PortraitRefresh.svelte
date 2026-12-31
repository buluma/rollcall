<script>
	import { onMount } from 'svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import { personLabel } from '#lib/person-picker.js';
	import { requestJson } from '#lib/rollcall-api.js';

	/** @typedef {import('#lib/person-picker.js').PickerPerson} Person */
	/** @typedef {{jobId?: string, running: boolean, state: string, done: number, total: number, updated: number, skipped: number, pinned: number, failed: number}} Status */
	let job = $state(/** @type {Status | null} */ (null));
	let people = $state(/** @type {Person[]} */ ([]));
	let picked = $state(/** @type {Person | null} */ (null));
	let query = $state(''), scope = $state('all'), busy = $state(false), error = $state('');
	let revision = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;

	function clear() {
		revision++;
		clearTimeout(timer);
		job = null;
		people = [];
		picked = null;
		query = '';
		scope = 'all';
		busy = false;
		error = 'Unlock Vault to regenerate portraits.';
	}

	/** @param {string} [action] */
	async function update(action = '') {
		const version = ++revision;
		clearTimeout(timer);
		busy = true;
		error = '';
		try {
			if (action === 'choose') {
				/** @type {{persons: Person[]}} */
				const data = await requestJson('/api/media/persons-names');
				if (version === revision) people = data.persons;
				return;
			}
			/** @type {Status} */
			const data = await requestJson('/api/media/portraits' + action, action ? {
				method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(action === '/cancel' ? { jobId: job?.jobId } : scope === 'all' ? { all: true } : { personId: picked?.id })
			} : {});
			if (version !== revision) return;
			job = data;
			if (data.running) timer = setTimeout(() => void update(), 1000);
		} catch (err) {
			if (version !== revision) return;
			clear();
			const detail = /** @type {Error} */ (err).message;
			if (!/unlock vault/i.test(detail)) error = detail;
		} finally {
			if (version === revision) busy = false;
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

<section class="maintenance-tools" aria-label="People portraits">
	<h2>People portraits</h2>
	<p>Rebuild portraits from original media, including Vault files. Pinned covers stay unchanged.</p>
	{#if job?.running}
		<p role="status">{job.state === 'waiting' ? 'Waiting for face indexing' : job.state === 'cancelling' ? 'Cancelling' : 'Regenerating'} · {job.done} of {job.total}</p>
		<progress value={job.done} max={job.total || 1} aria-label="Portrait progress"></progress>
		<button disabled={busy || job.state === 'cancelling'} onclick={() => update('/cancel')}>Cancel refresh</button>
	{:else if job}
		<div class="controls">
			<select aria-label="Portrait scope" disabled={busy} bind:value={scope} onchange={(event) => {
				if (event.currentTarget.value === 'one') void update('choose');
			}}>
				<option value="all">All people</option>
				<option value="one">One person</option>
			</select>
			{#if scope === 'one'}
				<PersonPicker {people} label="Choose a person" disabled={busy} bind:value={query} onpick={(person) => picked = person} />
			{/if}
			<button disabled={busy || (scope === 'one' && (!picked || query !== personLabel(picked)))} onclick={() => update('/start')}>Regenerate portraits</button>
		</div>
		{#if job.state !== 'idle'}
			<p role="status" class:maintenance-error={job.failed > 0 || job.state === 'failed'}>
				{job.state === 'cancelled' ? 'Cancelled' : job.state === 'failed' ? 'Refresh failed' : 'Complete'} · {job.updated} updated · {job.pinned} pinned · {job.skipped} skipped · {job.failed} failed
			</p>
		{/if}
	{:else if error}
		<p role="alert">{error}</p>
		<button disabled={busy} onclick={() => update()}>Refresh portrait status</button>
	{/if}
</section>

<style>
	.controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	progress { accent-color: var(--accent); margin-right: 12px; }
</style>
