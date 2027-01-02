<script>
	import { onMount } from 'svelte';
	import VaultUnlock from '#lib/VaultUnlock.svelte';
	import { isVaultLocked, requestJson } from '#lib/rollcall-api.js';

	/** @typedef {{username:string, minutes:number, nextRun:number, lastResult?:{finishedAt:string, ok:boolean, downloaded:number, skipped:number, error?:string}}} Monitor */
	/** @typedef {{id:string, username:string, trigger:string, status:string, downloaded:number, skipped:number, total:number, retryAt:number, error?:string, from?:string, to?:string}} Job */
	/** @typedef {{monitors:Monitor[], jobs:Job[], maxLimit:number, blockedUntil:number, limits:{kib:number, concurrency:number}}} Queue */
	let queue = $state(/** @type {Queue|null} */ (null));
	let username = $state(''), from = $state(''), to = $state(''), limit = $state(100);
	let handle = $state(''), minutes = $state(360), concurrency = $state(1), kib = $state(0);
	let busy = $state(false), message = $state(''), vaultLocked = $state(false), revision = 0;

	/** @param {Record<string,unknown>} [command] @returns {Promise<boolean>} whether the server accepted it */
	async function refresh(command) {
		if (busy) return false;
		const current = ++revision;
		if (command) busy = true;
		try {
			/** @type {Queue} */
			const result = await requestJson('/tiktok/download-monitor', command ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command) } : {});
			if (current !== revision) return false;
			if (!queue || command?.action === 'limits') ({ concurrency, kib } = result.limits);
			queue = result;
			vaultLocked = false;
			if (command) message = 'Saved.';
			else if (message !== 'Saved.') message = '';
			return true;
		} catch (error) {
			if (current !== revision) return false;
			if (isVaultLocked(error)) { clear(); return false; }
			message = /** @type {Error} */ (error).message;
			if (!command) queue = null;
			return false;
		} finally { if (current === revision) busy = false; }
	}
	/** The Vault was locked: nothing about the profiles may stay. */
	function clear() { revision++; queue = null; busy = false; username = handle = ''; message = ''; vaultLocked = true; }
	/** Drops a typed or pasted leading "@": the field shows its own, and the server takes the name either way. @param {Event & {currentTarget:HTMLInputElement}} event */
	function withoutAt(event) {
		const input = event.currentTarget, bare = input.value.replace(/^\s*@+/, '');
		if (bare !== input.value) input.value = bare;
		return bare;
	}
	onMount(() => {
		window.addEventListener('rollcall-vault-locked', clear);
		void refresh();
		const timer = setInterval(() => refresh(), 4000);
		return () => { revision++; clearInterval(timer); window.removeEventListener('rollcall-vault-locked', clear); };
	});
</script>

<section>
	<p role="status">{message}</p>
	{#if vaultLocked}<VaultUnlock purpose="manage downloads" onunlock={() => { vaultLocked = false; return refresh(); }} />{/if}
	{#if queue}
		{#if queue.blockedUntil > Date.now()}<p>Rate limited until {new Date(queue.blockedUntil).toLocaleString()}.</p>{/if}
		<div class="maintenance-sections">
			<section class="maintenance-tools">
				<h2>Unfinished downloads</h2>
				<p>Pause and cancel let active transfers finish. Saved files stay in the library.</p>
				{#each queue.jobs as job (job.id)}
					<div class="row">
						<div><strong>@{job.username}</strong> · {job.trigger} · {job.status}
							{#if job.from || job.to} · {job.from || 'Earliest'} – {job.to || 'Today'}{/if}
							<p>{job.downloaded} saved · {job.skipped} skipped · {job.total} matched
								{#if job.error} · {job.error}{/if}
								{#if job.status === 'queued' && job.retryAt > Date.now()} · Retry {new Date(job.retryAt).toLocaleString()}{/if}
							</p>
						</div>
						{#if job.status !== 'cancelling'}
							{@const paused = ['paused','failed'].includes(job.status)}
							<button disabled={busy} onclick={() => refresh({action:paused?'resume':'pause', id:job.id})}>{paused?'Resume':'Pause'}</button>
							<button disabled={busy} onclick={() => refresh({action:'cancel', id:job.id})}>Cancel</button>
						{/if}
					</div>
				{:else}<p>No unfinished jobs.</p>{/each}
			</section>
			<section class="maintenance-tools">
				<h2>Backfill a profile</h2>
				<p>Dates include both days in UTC. The range filters the newest posts listed, up to {queue.maxLimit} with the configured provider. TikWM lists at most 300.</p>
				<!-- A queued profile clears the form so the next backfill can't reuse its handle; a refused one keeps it for a retry. -->
				<form onsubmit={async (event) => { event.preventDefault(); if (await refresh({action:'backfill', username, from, to, limit})) username = from = to = ''; }}>
					<label>TikTok username<span class="handle"><span class="at" aria-hidden="true">@</span><input required value={username} oninput={(event) => (username = withoutAt(event))} placeholder="handle" /></span></label>
					<label>From<input type="date" bind:value={from} /></label>
					<label>Through<input type="date" bind:value={to} /></label>
					<label>Posts to check<input type="number" min="1" max={queue.maxLimit} required bind:value={limit} /></label>
					<button disabled={busy}>Queue backfill</button>
				</form>
			</section>
			<section class="maintenance-tools">
				<h2>Monitor profiles</h2>
				<p>Check the newest 20 posts now and at the selected interval. Enter an existing handle to change its frequency.</p>
				<form onsubmit={async (event) => { event.preventDefault(); if (await refresh({action:'monitor', username:handle, minutes})) handle = ''; }}>
					<label>Profile to monitor<span class="handle"><span class="at" aria-hidden="true">@</span><input required value={handle} oninput={(event) => (handle = withoutAt(event))} placeholder="handle" /></span></label>
					<label>Every (minutes)<input type="number" min="60" max="43200" required bind:value={minutes} /></label>
					<button disabled={busy}>Save schedule</button>
				</form>
				{#each queue.monitors as monitor (monitor.username)}
					<div class="row">
						<div><strong>@{monitor.username}</strong> · Every {monitor.minutes} min
							<p>Next check {new Date(monitor.nextRun).toLocaleString()}</p>
							{#if monitor.lastResult}
								{@const last = monitor.lastResult}
								<p>Last check {new Date(last.finishedAt).toLocaleString()} · {last.ok ? 'Completed' : last.error} · {last.downloaded} saved · {last.skipped} skipped</p>
							{:else}<p>Awaiting first check</p>{/if}
						</div>
						<button disabled={busy} onclick={() => refresh({action:'disable', username:monitor.username})}>Stop monitoring</button>
					</div>
				{:else}<p>No profiles monitored.</p>{/each}
			</section>
			<section class="maintenance-tools">
				<h2>Profile transfer limits</h2>
				<p>Applies to the next profile run, including manual and favorites downloads. Set bandwidth to 0 for unlimited.</p>
				<form onsubmit={(event) => { event.preventDefault(); void refresh({action:'limits', concurrency, kib}); }}>
					<label>Concurrent posts<input type="number" min="1" max="4" required bind:value={concurrency} /></label>
					<label>Total KiB/s<input type="number" min="0" max="1048576" required bind:value={kib} /></label>
					<button disabled={busy}>Save limits</button>
				</form>
			</section>
		</div>
	{/if}
</section>

<style>
	form, .row { display:flex; gap:12px; flex-wrap:wrap; align-items:end; margin-block:16px; }
	label { display:grid; gap:6px; }
	.row { border-top:1px solid var(--border); padding-top:14px; align-items:center; }
	.row div { flex:1 1 240px; overflow-wrap:anywhere; }
	.handle { position:relative; display:block; }
	.at { position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--muted); font-size:12px; pointer-events:none; }
	.handle input { padding-left:21px; }
</style>
