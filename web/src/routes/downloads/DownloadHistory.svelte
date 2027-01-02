<script>
	import { onMount } from 'svelte';
	import VaultUnlock from '#lib/VaultUnlock.svelte';
	import { isVaultLocked, notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';

	/** @typedef {{outcome:string, queuedAt:string, startedAt?:string, finishedAt?:string, error?:string}} Attempt */
	/** @typedef {Attempt & {id:string, username:string, videoId?:string, importJobId:string, reason?:string, previous:Attempt[]}} Row */
	/** @typedef {{username:string, lastSuccessAt:string|null, consecutiveFailures:number}} Profile */
	/** @typedef {{importJobId:string, startedAt:string, username:string, failed:number}} Run */
	/** @typedef {{running:boolean, progress?:{username:string, done:number, total:number, bytesPerSecond?:number}, rows:Row[], profiles:Profile[], runs:Run[], more:boolean}} Workspace */
	let data = $state(/** @type {Workspace | null} */ (null));
	let profile = $state(''), run = $state(''), outcome = $state(''), offset = $state(0);
	let message = $state('Loading…'), retrying = $state(false), retryError = $state('');
	let vaultLocked = $state(false);
	let revision = 0, alive = true;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	const selected = $derived(data?.runs.find(r => r.importJobId === run));
	const stats = $derived(new Map(data?.profiles.map(p => [p.username.toLowerCase(), p])));
	/** @param {string | null | undefined} value */
	const date = (value) => value ? new Date(value).toLocaleString() : 'Never';
	/** @param {string} value */
	const retryable = (value) => value === 'failed' || value === 'interrupted';

	async function load() {
		clearTimeout(timer);
		const current = ++revision;
		try {
			/** @type {Workspace} */
			const result = await requestJson('/tiktok/downloads?' + new URLSearchParams({ profile, run, outcome, offset: String(offset) }));
			if (!alive || current !== revision) return;
			data = result;
			vaultLocked = false;
			message = '';
			timer = setTimeout(load, result.running || retrying ? 1000 : 15000);
		} catch (err) {
			if (!alive || current !== revision) return;
			if (isVaultLocked(err)) { locked(); return; }
			data = null;
			message = /** @type {Error} */ (err).message;
		}
	}

	function locked() {
		clearTimeout(timer);
		revision++;
		data = null;
		vaultLocked = true;
		message = '';
		profile = run = outcome = retryError = '';
		offset = 0;
	}

	function unlocked() {
		vaultLocked = false;
		message = 'Loading…';
		return load();
	}

	/** @param {number} pageOffset */
	function show(pageOffset) {
		offset = pageOffset;
		void load();
	}

	/** @param {string} batch @param {string} [id] */
	async function retry(batch, id) {
		retrying = true;
		retryError = '';
		clearTimeout(timer);
		timer = setTimeout(load, 1000);
		try {
			await requestJson('/tiktok/downloads/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: batch, id }) });
			notifyMediaChanged();
		} catch (err) {
			retryError = /** @type {Error} */ (err).message;
		} finally {
			retrying = false;
			if (alive && data) void load();
		}
	}

	onMount(() => {
		void load();
		window.addEventListener('rollcall-vault-locked', locked);
		return () => { alive = false; clearTimeout(timer); window.removeEventListener('rollcall-vault-locked', locked); };
	});
</script>

<section>
	{#if vaultLocked}<VaultUnlock purpose="see downloads" onunlock={unlocked} />{:else}<button onclick={() => void load()}>Refresh</button>{/if}
	{#if message}<p role="status">{message}</p>{/if}
	{#if data}
		<div class="transfer" role="status">
			{#if data.progress}
				<strong>@{data.progress.username}</strong>
				<progress value={data.progress.done} max={data.progress.total || 1}></progress>
				{data.progress.done} / {data.progress.total} · {((data.progress.bytesPerSecond || 0) / 1024).toFixed(1)} KiB/s
			{:else}
				{data.running || retrying ? 'Preparing downloads…' : 'Queue idle'}
			{/if}
		</div>
		<div class="filters">
			<label>Profile
				<select bind:value={profile} onchange={() => queueMicrotask(() => show(0))}>
					<option value="">All profiles</option>
					{#each data.profiles as p}<option value={p.username}>@{p.username}</option>{/each}
				</select>
			</label>
			<label>Run
				<select bind:value={run} onchange={() => queueMicrotask(() => show(0))}>
					<option value="">All runs</option>
					{#each data.runs as r}<option value={r.importJobId}>{date(r.startedAt)} · {r.username} · {r.importJobId.slice(0, 8)}</option>{/each}
				</select>
			</label>
			<label>Outcome
				<select bind:value={outcome} onchange={() => queueMicrotask(() => show(0))}>
					<option value="">All outcomes</option>
					{#each ['queued', 'running', 'downloaded', 'synced', 'skipped', 'failed', 'interrupted'] as state}<option value={state}>{state}</option>{/each}
				</select>
			</label>
			{#if selected?.failed}<button disabled={retrying || data.running} onclick={() => retry(run)}>Retry all failures in run ({selected.failed})</button>{/if}
		</div>
		{#if retryError}<p role="alert">{retryError}</p>{/if}
		{#if !data.rows.length}
			<p>{data.runs.length ? 'No matching downloads.' : 'No profile or favorites runs yet.'}</p>
		{:else}
			<div class="history">
				<table>
					<thead><tr><th>Profile</th><th>Post / run</th><th>Outcome</th><th>Attempts</th><th>Action</th></tr></thead>
					<tbody>
						{#each data.rows as row (row.id)}
							{@const stat = stats.get(row.username.toLowerCase())}
							<tr>
								<td><strong>@{row.username}</strong><small>Last successful sync {date(stat?.lastSuccessAt)}</small><small>{stat?.consecutiveFailures} consecutive {stat?.consecutiveFailures === 1 ? 'failure' : 'failures'}</small></td>
								<td>{row.videoId || 'Profile listing'}<br /><button class="link-btn" title={row.importJobId} onclick={() => { run = row.importJobId; show(0); }}>Run {row.importJobId.slice(0, 8)}</button></td>
								<td class:failure={retryable(row.outcome)}>{row.outcome}<small>{row.reason || row.error || ''}</small></td>
								<td>
									<details>
										<summary>{date(row.finishedAt || row.startedAt || row.queuedAt)} · {row.previous.length + 1}</summary>
										{#each [...row.previous, row] as attempt}
											<p>{attempt.outcome} {attempt.error || ''}<small>Queued {date(attempt.queuedAt)}</small>
												{#if attempt.startedAt}<small>Started {date(attempt.startedAt)}</small>{/if}
												{#if attempt.finishedAt}<small>Finished {date(attempt.finishedAt)}</small>{/if}</p>
										{/each}
									</details>
								</td>
								<td>{#if retryable(row.outcome)}<button disabled={retrying || data.running} onclick={() => retry(row.importJobId, row.id)}>Retry</button>{/if}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
		{#if offset || data.more}
			<div class="filters">
				<button disabled={!offset} onclick={() => show(offset - 50)}>Previous</button>
				<button disabled={!data.more} onclick={() => show(offset + 50)}>Next</button>
			</div>
		{/if}
	{/if}
</section>

<style>
	.filters, .transfer { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; margin: 18px 0; }
	.transfer { align-items: center; }
	label { display: grid; gap: 6px; max-width: 100%; }
	button:not(.link-btn) { min-width: 0; padding: 9px 12px; font: inherit; color: var(--text); background: var(--card-bg); border: 1px solid var(--border); border-radius: var(--media-radius); }
	select { min-width: 0; }
	button, summary { cursor: pointer; }
	button:disabled { opacity: .55; cursor: default; }
	.history { overflow: auto; background: var(--card-bg); border: 1px solid var(--border); border-radius: var(--card-radius); }
	table { width: 100%; border-collapse: collapse; font-size: .9rem; }
	th, td { text-align: left; vertical-align: top; padding: 14px; }
	td { border-top: 1px solid var(--border); }
	small { display: block; color: var(--muted); margin-top: 5px; }
	.failure, [role="alert"] { color: var(--danger); }
</style>
