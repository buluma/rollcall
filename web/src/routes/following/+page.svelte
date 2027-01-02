<script>
	import { onMount } from 'svelte';
	import { notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';

	const PAGE_SIZE = 30;
	const MAX_FETCH_COUNT = 500;
	const STORAGE_KEY = 'following-last-handle';
	/** @typedef {{uniqueId: string, firstSeen?: number, lastSeen?: number, nickname?: string, avatar?: string, inLibrary?: boolean, personId?: string, personSlug?: string, personName?: string}} FollowedUser */
	/** @typedef {{busy?: boolean, text?: string, kind?: string}} DownloadState */
	/** @typedef {{running?: boolean, username?: string, done?: number, total?: number, downloaded?: number, skipped?: number, failed?: number}} ProfileProgress */
	let username = $state('');
	let activeUsername = '';
	let requestCount = $state(PAGE_SIZE);
	let visibleLimit = $state(PAGE_SIZE);
	let loading = $state(false);
	// Stays set when a reload fails, so that the next change tries again.
	let loaded = false;
	let status = $state('');
	/** @typedef {{type:'follow'|'unfollow'|'refollow'|'rename', handle:string, from?:string, at:number}} Change */
	/** @typedef {{username:string, users?:FollowedUser[], hasMore?:boolean, total?:number, observedAt?:number, source?:string, count?:number, complete?:boolean, cached?:boolean, refreshFailed?:boolean, rateLimited?:boolean, events?:Change[]}} Snapshot */
	let snapshot = $state(/** @type {Snapshot | null} */ (null));
	// Saved avatars come from the last sync, and TikTok may expire their links.
	let brokenAvatars = $state(/** @type {Set<string>} */ (new Set()));
	const labels = {follow:'First observed', unfollow:'Unfollow observed', refollow:'Refollow observed', rename:'Handle changed'};
	let revision = 0;
	let membership = $state('all');
	const savedUsers = $derived(snapshot?.users || []);
	const users = $derived(savedUsers.slice(0, visibleLimit));
	const visibleUsers = $derived(membership === 'all' ? users : users.filter((user) => Boolean(user.inLibrary) === (membership === 'library')));
	// Accounts kept from earlier lists can outnumber the provider's total; it says nothing about them.
	const total = $derived(typeof snapshot?.total === 'number' && snapshot.total >= savedUsers.length ? ` · ${snapshot.total} total` : '');
	const summary = $derived(snapshot ? `@${snapshot.username} · ${visibleUsers.length} matching · ${users.length} loaded${total} · ${users.filter((user) => user.inLibrary).length} in library` : '');
	let downloads = $state(/** @type {Record<string, DownloadState>} */ ({}));
	let alive = true;
	/** @type {Set<ReturnType<typeof setTimeout>>} */
	const timers = new Set();

	/** @param {'load' | 'refresh' | 'fetch-more' | 'sync'} action */
	async function loadFollowing(action = 'load') {
		if (loading && action !== 'sync') return;
		const current = ++revision;
		loading = true;
		if (action === 'load') {
			activeUsername = username.trim();
			if (!activeUsername) { try { activeUsername = localStorage.getItem(STORAGE_KEY) || ''; } catch { /* Optional preference. */ } }
			visibleLimit = PAGE_SIZE;
			requestCount = PAGE_SIZE;
			snapshot = null;
			loaded = false;
		}
		const fetchMore = action === 'fetch-more';
		const nextLimit = users.length + PAGE_SIZE;
		const requestedCount = fetchMore
			? Math.min(MAX_FETCH_COUNT, Math.max(requestCount + PAGE_SIZE, nextLimit))
			: requestCount;
		status = 'Loading…';
		try {
			const mode = action === 'refresh' || fetchMore ? 'refresh' : 'saved';
			const params = new URLSearchParams({ count: String(requestedCount), mode });
			if (activeUsername) params.set('username', activeUsername);
			/** @type {Snapshot} */
			const data = await requestJson(`/tiktok/following?${params}`);
			if (!alive || current !== revision) return;
			snapshot = data;
			loaded = true;
			if (fetchMore && !data.refreshFailed) visibleLimit = nextLimit;
			requestCount = data.count || requestedCount;
			activeUsername = data.username;
			if (!username.trim()) username = activeUsername;
			try { if (activeUsername) localStorage.setItem(STORAGE_KEY, activeUsername); } catch { /* Optional preference. */ }
			status = '';
		} catch (err) { if (alive && current === revision) status = `Load failed: ${/** @type {Error} */ (err).message}`; }
		finally { if (alive && current === revision) loading = false; }
	}

	/** @param {string} handle @param {DownloadState} patch */
	function setDownload(handle, patch) { downloads = { ...downloads, [handle]: { ...downloads[handle], ...patch } }; }
	/** @param {string} handle */
	async function pollIndexing(handle, retries = 0) {
		if (!alive) return;
		try {
			/** @type {{running?: boolean, error?: string | null}} */
			const result = await requestJson('/api/media/index-status');
			if (!alive) return;
			if (!result.running) { setDownload(handle, { kind: result.error ? 'error' : 'success', text: result.error ? `Indexing failed: ${result.error}` : 'Indexing complete — see People.' }); notifyMediaChanged(); return; }
			retries = 0;
		} catch { if (++retries > 5) { if (alive) setDownload(handle, { kind: 'error', text: 'Could not confirm indexing finished — check status.' }); return; } }
		const timer = setTimeout(() => { timers.delete(timer); void pollIndexing(handle, retries); }, 2000);
		timers.add(timer);
	}
	/** @param {string} handle */
	async function downloadProfile(handle) {
		if (downloads[handle]?.busy) return;
		setDownload(handle, { busy: true, text: 'Downloading…', kind: '' });
		let active = true;
		const timer = setInterval(async () => {
			try {
				/** @type {ProfileProgress} */
				const progress = await requestJson('/tiktok/download-profile/status');
				if (alive && active && progress.running && progress.username === handle) setDownload(handle, { text: `Downloading @${progress.username}'s profile… ${progress.done}/${progress.total} (${progress.downloaded} new, ${progress.skipped} skipped${progress.failed ? `, ${progress.failed} failed` : ''})` });
			} catch { /* The download request reports errors. */ }
		}, 1000);
		timers.add(timer);
		try {
			/** @type {{downloaded: number, skipped: number, failed?: unknown[]}} */
			const result = await requestJson('/tiktok/download-profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: handle }) });
			active = false;
			if (alive) { setDownload(handle, { kind: 'success', text: `Downloaded ${result.downloaded}, skipped ${result.skipped}${result.failed?.length ? `, ${result.failed.length} failed` : ''}.${result.downloaded > 0 ? ' Indexing started.' : ''}` }); if (result.downloaded > 0) { notifyMediaChanged(); void pollIndexing(handle); } }
		} catch (err) { active = false; if (alive) setDownload(handle, { kind: 'error', text: `Download failed: ${/** @type {Error} */ (err).message}` }); }
		finally { clearInterval(timer); timers.delete(timer); if (alive) setDownload(handle, { busy: false }); }
	}
	onMount(() => {
		const mediaChanged = () => {
			if (!loaded && !loading) return;
			snapshot = null;
			void loadFollowing('sync');
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		window.addEventListener('rollcall-vault-locked', mediaChanged);
		void loadFollowing();
		return () => {
			alive = false;
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			window.removeEventListener('rollcall-vault-locked', mediaChanged);
			for (const timer of timers) clearInterval(timer);
		};
	});
</script>

<svelte:head><title>Following · Rollcall</title></svelte:head>
<main>
	<header class="workspace-heading"><p>Accounts a TikTok handle follows, and which ones are already in your library.</p><a class="workspace-heading-link" href="/downloads?tab=profiles">Profile backfills and monitoring</a></header>
	<form class="tab-toolbar" onsubmit={(event) => { event.preventDefault(); void loadFollowing(); }}>
		<input id="following-username" class="search-input" type="text" placeholder="TikTok handle…" aria-label="TikTok handle" bind:value={username} />
		<button id="following-load-btn" disabled={loading}>Load following</button>
		{#if snapshot}<button type="button" disabled={loading} onclick={() => loadFollowing('refresh')}>Refresh following</button>{/if}
		<span id="following-status" class="dup-scan-status" role="status">{summary}{summary && status ? ' · ' : ''}{status}</span>
	</form>
	{#if snapshot?.observedAt}
		<section aria-label="Following sync">
			{#if snapshot.rateLimited}<p role="alert">TikWM is rate limiting downloads. Showing the saved list; refresh again later.</p>{:else if snapshot.refreshFailed}<p role="alert">Refresh failed. Showing the saved list.</p>{/if}
			<p>{snapshot.cached ? 'Saved' : 'Updated'} · {snapshot.source} · Last successful sync {new Date(snapshot.observedAt).toLocaleString()} · {snapshot.complete ? 'Complete listing' : 'Partial listing'}</p>
			{#if !snapshot.complete || snapshot.source === 'Export'}<p>Accounts absent from this listing are retained until a complete live sync confirms removal.</p>{/if}
			<details>
				<summary>Following history</summary>
				<p>Dates show when Rollcall observed a change. The first sync sets the baseline.</p>
				{#each (snapshot.events || []).slice().reverse() as change}
					<p>{new Date(change.at).toLocaleString()} · {labels[change.type]} · <strong>{change.from ? `@${change.from} → ` : ''}@{change.handle}</strong></p>
				{:else}<p>No changes observed yet.</p>{/each}
			</details>
		</section>
	{/if}
	{#if users.length}
		<div class="tab-toolbar">
			<label for="following-membership">Filter loaded accounts</label>
			<select id="following-membership" bind:value={membership}>
				<option value="all">All</option>
				<option value="new">New</option>
				<option value="library">In library</option>
			</select>
		</div>
	{/if}
	<div id="following-list" class="following-list">
		{#each visibleUsers as user (user.uniqueId)}
			<article class="following-card" class:in-library={Boolean(user.inLibrary)}>
				<span class="following-badge">{user.inLibrary ? 'In library' : 'New'}</span>
				{#if user.avatar && !brokenAvatars.has(user.avatar)}<img class="following-avatar" src={user.avatar} alt={user.nickname || user.uniqueId || ''} loading="lazy" onerror={() => { if (user.avatar) brokenAvatars = new Set(brokenAvatars).add(user.avatar); }} />{:else}<div class="following-avatar" aria-hidden="true"></div>{/if}
				<div class="following-nickname">{user.nickname || user.uniqueId || 'Unknown'}</div>
				<a class="following-handle" href={`https://www.tiktok.com/@${encodeURIComponent(user.uniqueId)}`} target="_blank" rel="noopener noreferrer">@{user.uniqueId}</a>
				{#if user.lastSeen && user.lastSeen !== snapshot?.observedAt}<small>Last seen {new Date(user.lastSeen).toLocaleDateString()}</small>{/if}
				{#if user.personId}<a class="following-person-link" href={`/person/${encodeURIComponent(user.personSlug || user.personId)}`}>{user.personName || 'View person'}</a>
				{:else if !user.inLibrary}<button class="following-download-btn" type="button" disabled={downloads[user.uniqueId]?.busy} onclick={() => downloadProfile(user.uniqueId)}>Download profile</button><span class="following-download-status" class:success={downloads[user.uniqueId]?.kind === 'success'} class:error={downloads[user.uniqueId]?.kind === 'error'} role="status">{downloads[user.uniqueId]?.text || ''}</span>{/if}
			</article>
		{/each}
	</div>
	{#if users.length && !visibleUsers.length}<p class="empty-state" role="status">No loaded accounts match this filter.</p>{/if}
	{#if users.length < savedUsers.length}
		<button id="following-more-btn" type="button" disabled={loading} onclick={() => { visibleLimit += PAGE_SIZE; }}>Load more</button>
	{:else if snapshot?.hasMore && requestCount < MAX_FETCH_COUNT}
		<button type="button" disabled={loading} onclick={() => loadFollowing('fetch-more')}>Fetch more from TikTok</button>
	{/if}
	{#if snapshot && !users.length}<p class="empty-state">No followed accounts found.</p>{/if}
</main>
