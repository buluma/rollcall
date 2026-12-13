<script>
	import { onMount } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';

	/** @typedef {{personId:string, name:string, handle:string, failedHandle?:string, favorite:boolean, available:boolean, lastSync?:string, lastCheck:string, failedAt:string, mediaCount:number, error:string, reason:string, misses:number}} Profile */
	/** @typedef {{handle:string, nickname?:string, followerCount?:number, verified?:boolean, differentAccount?:boolean, token:string}} Preview */
	const endpoint = '/tiktok/profile-recovery';
	let profiles = $state(/** @type {Profile[]} */ ([]));
	let drafts = $state(/** @type {Record<string,string>} */ ({}));
	let preview = $state(/** @type {(Preview & {personId:string}) | undefined} */ (undefined));
	let busy = $state(false), error = $state(''), message = $state('');
	let generation = 0;

	/** @param {string | undefined} value */
	const date = (value) => value ? new Date(value).toLocaleString() : 'No recorded sync';
	/** @type {Record<string,string>} */
	const causes = { not_found: 'TikTok reported account not found', missing_identity: 'TikTok page had no account identity', widespread: 'Widespread failure, misses ignored' };

	/** @param {string} [action] @param {string} [personId] */
	async function update(action = '', personId = '') {
		const request = ++generation;
		const token = preview?.token;
		preview = undefined;
		busy = true;
		error = message = '';
		try {
			if (action) {
				const result = await requestJson(endpoint, {
					method: 'POST', headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ personId, action, ...(action === 'preview' ? { handle: drafts[personId]?.trim() } : {}), ...(action === 'relink' ? { token, confirm: true } : {}) })
				}).catch((err) => {
					// The row left the queue elsewhere. Keep the error and show the current list.
					if (/** @type {{status?:number}} */ (err).status !== 404) throw err;
					if (request === generation) error = err.message;
				});
				if (request !== generation) return;
				if (result && action === 'preview') {
					preview = { .../** @type {Preview} */ (result), personId };
					return;
				}
				if (result) message = action === 'restore' ? 'Monitoring restored.' : action === 'relink' ? 'Profile relinked. Monitoring preference unchanged.' : action === 'dismiss' ? 'Profile dismissed.' : 'Recheck complete.';
			}
			const data = /** @type {{profiles:Profile[]}} */ (await requestJson(endpoint));
			if (request === generation) profiles = data.profiles;
		} catch (err) {
			if (request === generation) {
				error = /** @type {Error} */ (err).message;
				if (!action) profiles = [];
			}
		} finally {
			if (request === generation) busy = false;
		}
	}

	onMount(() => {
		const refresh = () => { profiles = []; drafts = {}; void update(); };
		window.addEventListener('rollcall-vault-locked', refresh);
		window.addEventListener('rollcall-media-changed', refresh);
		void update();
		return () => {
			generation++;
			window.removeEventListener('rollcall-vault-locked', refresh);
			window.removeEventListener('rollcall-media-changed', refresh);
		};
	});
</script>

<section class="review-header">
	<div><h2>Profile recovery</h2><p>Review failed favorites syncs. Rechecking a profile leaves monitoring unchanged.</p></div>
	<button disabled={busy} onclick={() => update()}>Refresh</button>
</section>
{#if error}<p role="alert">{error}</p>{/if}
{#if busy}<p role="status">Checking profiles…</p>{:else if message}<p role="status">{message}</p>{/if}
{#if !busy && !error && !profiles.length}<p class="empty-state">No profiles need recovery.</p>{/if}
{#each profiles as row (row.personId)}
	<article>
		<h3><a href={`/person/${encodeURIComponent(row.personId)}`}>{row.name}</a> · {row.handle}</h3>
		<p>{row.favorite ? 'Monitoring' : 'Monitoring off'} · {row.mediaCount} retained Library files · {row.misses} counted misses</p>
		<p>Last successful sync · {date(row.lastSync)}<br />Last check · {date(row.lastCheck)} {row.available ? '· Reachable' : ''}</p>
		<p>Last failure {row.failedHandle ? `for ${row.failedHandle}` : ''} · {date(row.failedAt)} · {causes[row.reason] || 'Cause unknown'} ({row.error})</p>
		<div class="actions">
			<button disabled={busy} onclick={() => update('recheck', row.personId)}>Recheck</button>
			{#if row.available && !row.favorite}
				<button disabled={busy} onclick={() => update('restore', row.personId)}>Restore monitoring</button>
			{/if}
			<button disabled={busy} onclick={() => update('dismiss', row.personId)}>Dismiss</button>
			<input aria-label="Replacement handle" placeholder="@replacement" disabled={busy} bind:value={drafts[row.personId]} oninput={() => preview = undefined} />
			<button disabled={busy || !drafts[row.personId]?.trim()} onclick={() => update('preview', row.personId)}>Preview replacement</button>
		</div>
		{#if preview?.personId === row.personId}
			<p>{preview.nickname || preview.handle} {preview.verified ? '· Verified' : ''} {preview.followerCount != null ? `· ${preview.followerCount} followers` : ''}</p>
			{#if preview.differentAccount}<p><strong>This is a different TikTok account from the one last seen for {row.handle}.</strong> Relink only if you recognize the person.</p>{/if}
			<p>Link {preview.handle} to {row.name} in place of {row.handle}? Future favorites syncs will use {preview.handle}. Existing media keeps its original attribution.</p>
			<div class="actions">
				<button disabled={busy} onclick={() => update('relink', row.personId)}>Confirm relink</button>
				<button onclick={() => preview = undefined}>Cancel</button>
			</div>
		{/if}
	</article>
{/each}

<style>
	article { background:var(--card-bg); border:1px solid var(--border); border-radius:12px; margin:12px 0; padding:16px; overflow-wrap:anywhere; }
	h3 { margin:0; }
	p { color:var(--muted); line-height:1.6; }
	.actions, .review-header { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
	input { max-width:100%; padding:9px; border:1px solid var(--border); border-radius:6px; background:var(--bg); color:var(--text); }
</style>
