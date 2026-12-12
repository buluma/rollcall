<script>
	import { SvelteSet } from 'svelte/reactivity';
	import { onMount } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { hoverPlay } from '#lib/hover-play.js';
	import { matchContext } from '#lib/media-format.js';
	import { ApiError, deleteMediaBatch, getAuthStatus, getStoredToken, notifyMediaChanged, passwordLogin, requestJson, setStoredToken } from '#lib/rollcall-api.js';

	/** @typedef {Pick<import('#lib/rollcall-api.js').MediaFile, 'url' | 'type'> & {size?: number, similarity?: number, matchType?: string}} DuplicateFile */
	/** @typedef {{id: string, files: DuplicateFile[]}} DuplicateGroup */
	/**
	 * @typedef {object} DuplicateScan
	 * @property {'idle' | 'running' | 'complete' | 'failed'} state
	 * @property {number} [processed]
	 * @property {number} [total]
	 * @property {number} [cached]
	 * @property {number} [newlyHashed]
	 * @property {number} [failed]
	 * @property {number} [skipped]
	 * @property {number} [recoverableBytes]
	 * @property {string[]} [failedUrls]
	 * @property {string} [scannedAt]
	 * @property {DuplicateGroup[]} [groups]
	 * @property {string} [error]
	 */
	/** @typedef {{sourceUrl: string, context?: {caption?: string, postedAt?: string | number | null}}} ImageSource */
	/** @typedef {{kind: 'exact' | 'face' | 'visual', score: number, region?: {x: number, y: number, w: number, h: number} | null}} MatchEvidence */
	/** @typedef {ImageSource & {mediaUrl?: string | null, mediaType?: 'image' | 'video' | null, evidence?: MatchEvidence[]}} ReverseMatch */

	let auth = $state({ loading: true, configured: false, authenticated: false });
	let authRequired = $state(false), password = $state(''), token = $state(''), authError = $state(''), authBusy = $state(false);
	const selected = new SvelteSet(/** @type {string[]} */ ([]));
	/** @type {DuplicateGroup[]} */
	let groups = $state([]);
	/** @type {string[]} */
	let failedUrls = $state([]);
	/** @type {string | null | undefined} */
	let scanAt;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let scanTimer;
	let scanned = $state(false), scanning = $state(false), scanStatus = $state('');
	let scanRevision = 0, searchRevision = 0, sourceRevision = 0;
	let error = $state(''), message = $state(''), busy = $state(false);
	let searchBusy = $state(false), searchStatus = $state(''), includeFaces = $state(false), sourcesOpen = $state(false), sourceStatus = $state(''), sourceBusy = $state(false);
	/** @type {ReverseMatch[]} */
	let matches = $state([]);
	/** @type {ImageSource[]} */
	let sources = $state([]);
	/** @type {HTMLFormElement | undefined} */
	let queryForm = $state();
	/** @type {HTMLFormElement | undefined} */
	let sourceForm = $state();
	let pendingMedia = '';
	let selectedBytes = $derived(groups.flatMap((group) => group.files).filter((file) => selected.has(file.url)).reduce((sum, file) => sum + (Number(file.size) || 0), 0));

	/** @param {unknown} err @param {string} [fallback] */
	function errorMessage(err, fallback = 'Could not complete the request.') {
		// Accept any thrown object with a message, not only Error instances.
		const text = /** @type {{message?: unknown} | null | undefined} */ (err)?.message;
		return typeof text === 'string' && text ? text : fallback;
	}
	/** @param {unknown} err */
	function handleError(err) {
		if (err instanceof ApiError && err.status === 401) { authRequired = true; return; }
		error = errorMessage(err);
	}
	/** @param {string} url */
	function filename(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}
	/** @param {number} bytes */
	function formatBytes(bytes) {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
		const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
		return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
	}
	/** @param {DuplicateGroup[]} nextGroups */
	function resetSelections(nextGroups) {
		selected.clear();
		for (const group of nextGroups) {
			if (group.files.every((file) => file.matchType === 'exact')) {
				for (const file of group.files.slice(1)) selected.add(file.url);
			}
		}
	}
	/** @param {DuplicateScan} data */
	function applyScan(data) {
		clearTimeout(scanTimer);
		if (data.state === 'running') {
			scanning = true;
			scanStatus = `Scanning ${Number(data.processed) || 0}/${Number(data.total) || 0}…`;
			if (typeof data.cached === 'number') scanStatus += ` ${data.cached} cached, ${data.newlyHashed || 0} newly hashed, ${data.failed || 0} failed.`;
			scanTimer = setTimeout(loadScan, 750);
			return;
		}
		scanning = false;
		if (data.state === 'complete') {
			scanned = true;
			if (scanAt !== (data.scannedAt || null)) { groups = data.groups || []; scanAt = data.scannedAt || null; resetSelections(groups); }
			const skipped = Number(data.skipped) || 0;
			failedUrls = Array.isArray(data.failedUrls) ? data.failedUrls : [];
			scanStatus = `Checked ${data.total} files, found ${groups.length} possible duplicate group${groups.length === 1 ? '' : 's'}.${skipped ? ` ${skipped} could not be checked.` : ''}`;
			if (typeof data.cached === 'number') scanStatus += ` ${data.cached} cached, ${data.newlyHashed || 0} newly hashed. ${formatBytes(data.recoverableBytes || 0)} recoverable.`;
		} else if (data.state === 'failed') { scanned = false; scanStatus = `Scan failed: ${data.error || 'Unknown error'}`; }
		else { scanned = false; groups = []; selected.clear(); scanAt = undefined; scanStatus = ''; failedUrls = []; }
	}
	async function loadScan() {
		const revision = ++scanRevision;
		try {
			/** @type {DuplicateScan} */
			const data = await requestJson('/api/media/duplicates/status');
			if (revision === scanRevision) applyScan(data);
		} catch (err) { if (revision === scanRevision) { scanning = false; scanStatus = `Could not load duplicate scan: ${errorMessage(err)}`; handleError(err); } }
	}
	async function startScan() {
		if (scanning || busy) return;
		const revision = ++scanRevision; scanning = true; scanStatus = 'Scanning…'; groups = []; selected.clear(); scanned = false; scanAt = undefined; error = '';
		try {
			/** @type {DuplicateScan} */
			const data = await requestJson('/api/media/duplicates/scan', { method: 'POST' });
			if (revision !== scanRevision) return;
			applyScan(data);
			await loadScan();
		} catch (err) { if (revision === scanRevision) { scanning = false; scanStatus = `Scan failed: ${errorMessage(err)}`; handleError(err); } }
	}
	/** @param {string} url @param {boolean} checked */
	function selectFile(url, checked) { if (checked) selected.add(url); else selected.delete(url); }
	/** @param {DuplicateFile} file @param {DuplicateGroup} group */
	function keepFile(file, group) {
		for (const item of group.files) selectFile(item.url, item.url !== file.url);
	}
	/** @param {string[]} urls @param {string[]} [keepUrls] */
	function removeDeleted(urls, keepUrls = []) {
		const deleted = new Set(urls);
		groups = groups.map((group) => ({ ...group, files: group.files.filter((file) => !deleted.has(file.url)) })).filter((group) => group.files.length > 1 || group.files.some((file) => keepUrls.includes(file.url)));
	}
	/** @param {string} url */
	async function deleteOne(url) {
		if (!window.confirm(`Delete "${url.split('/').pop() || url}"? This removes the file from disk and cannot be undone.`)) return;
		busy = true; error = ''; message = '';
		try {
			await requestJson('/api/media/media', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
			notifyMediaChanged();
			removeDeleted([url]);
			for (const item of selected) {
				if (item === url || !groups.some((group) => group.files.some((file) => file.url === item))) selected.delete(item);
			}
		} catch (err) { handleError(err); } finally { busy = false; }
	}
	async function deleteSelected() {
		const urls = [...selected];
		if (!urls.length || !window.confirm(`Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? This removes them from disk and cannot be undone.`)) return;
		busy = true; error = ''; message = '';
		try {
			const { deleted, failed } = await deleteMediaBatch(urls);
			if (deleted.length) notifyMediaChanged();
			removeDeleted(deleted, failed); selected.clear();
			for (const url of failed) selected.add(url);
			if (failed.length) error = `${failed.length} file${failed.length === 1 ? '' : 's'} could not be deleted and remain selected.`;
			else message = `Deleted ${deleted.length} file${deleted.length === 1 ? '' : 's'}.`;
		} catch (err) { handleError(err); } finally { busy = false; }
	}
	async function initialize() {
		const saved = getStoredToken(); if (saved) setStoredToken(saved);
		try { auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (!authRequired) { await loadScan(); if (!authRequired) void searchPendingMedia(); } }
		catch (err) { auth = { loading: false, configured: false, authenticated: false }; authRequired = true; authError = errorMessage(err); }
	}
	/** @param {SubmitEvent} event */
	async function signIn(event) {
		event.preventDefault(); authBusy = true; authError = '';
		try { if (auth.configured) await passwordLogin(password); else setStoredToken(token.trim()); auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (authRequired) throw new Error('Sign-in was not accepted.'); password = ''; token = ''; await loadScan(); if (!authRequired) void searchPendingMedia(); }
		catch (err) { authError = errorMessage(err, 'Sign-in failed.'); } finally { authBusy = false; }
	}
	/** @param {string} url */
	function validSource(url) {
		try { const parsed = new URL(url, window.location.origin); return ['http:', 'https:'].includes(parsed.protocol) && (!url.startsWith('/') || (parsed.origin === window.location.origin && parsed.pathname.startsWith('/media-files/'))) ? parsed.href : ''; }
		catch { return ''; }
	}
	/** @param {ReverseMatch} match */
	// Only called from the preview button, which renders when mediaUrl is a /media-files/ path and mediaType is image or video.
	function openMatch(match) { openViewer([{ url: /** @type {string} */ (match.mediaUrl), type: /** @type {'image' | 'video'} */ (match.mediaType), sourceUrl: match.sourceUrl }], 0); }
	/** @param {FormData} body */
	async function runSearch(body) {
		const revision = ++searchRevision; searchBusy = true; matches = []; searchStatus = 'Searching…';
		try {
			/** @type {{matches?: ReverseMatch[], indexedCount: number, skippedCount?: number}} */
			const data = await requestJson('/api/media/reverse-search', { method: 'POST', body });
			if (revision !== searchRevision) return;
			matches = data.matches || [];
			searchStatus = matches.length ? `${matches.length} matches found.` : data.indexedCount === 0 ? 'No images are indexed yet. Add an authorized image under Manage authorized images.' : 'No matches found.';
			if (data.skippedCount) searchStatus += ` ${data.skippedCount} library items could not be searched.`;
		} catch (err) { if (revision === searchRevision) { searchStatus = errorMessage(err); if (err instanceof ApiError && err.status === 401) authRequired = true; } }
		finally { if (revision === searchRevision) searchBusy = false; }
	}
	/** @param {SubmitEvent} event */
	function submitSearch(event) { event.preventDefault(); void runSearch(new FormData(queryForm)); }
	async function searchPendingMedia() {
		const media = pendingMedia; pendingMedia = '';
		if (!media || !media.startsWith('/media-files/')) return;
		const revision = ++searchRevision; searchBusy = true; searchStatus = 'Loading image…';
		try {
			const token = getStoredToken();
			const response = await fetch(media, { credentials: 'same-origin', headers: token ? { 'X-Indexer-Token': token } : {} });
			if (!response.ok) throw new Error(`Unable to load image (HTTP ${response.status}).`);
			const image = await response.blob();
			if (revision !== searchRevision) return;
			const body = new FormData(); body.append('image', image, 'library-image');
			if (includeFaces) body.append('includeFaces', 'true');
			await runSearch(body);
		} catch (err) { if (revision === searchRevision) { searchStatus = errorMessage(err); searchBusy = false; } }
	}
	async function loadSources() {
		const revision = ++sourceRevision;
		try {
			/** @type {{sources?: ImageSource[]}} */
			const data = await requestJson('/api/media/reverse-search/sources');
			if (revision === sourceRevision) sources = data.sources || [];
		} catch (err) { if (revision === sourceRevision) sourceStatus = errorMessage(err); }
	}
	/** @param {SubmitEvent} event */
	async function addSource(event) {
		event.preventDefault(); sourceBusy = true; sourceStatus = 'Indexing…';
		try { await requestJson('/api/media/reverse-search/sources', { method: 'POST', body: new FormData(sourceForm) }); sourceForm?.reset(); await loadSources(); sourceStatus = 'Image added to the index.'; }
		catch (err) { sourceStatus = errorMessage(err); } finally { sourceBusy = false; }
	}
	/** @param {string} sourceUrl */
	async function revokeSource(sourceUrl) {
		sourceBusy = true;
		try { await requestJson('/api/media/reverse-search/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceUrl }) }); searchRevision++; matches = []; searchStatus = ''; searchBusy = false; await loadSources(); sourceStatus = 'Authorization revoked and image removed from the index.'; }
		catch (err) { sourceStatus = errorMessage(err); } finally { sourceBusy = false; }
	}
	onMount(() => {
		pendingMedia = new URLSearchParams(window.location.search).get('media') || '';
		try {
			pendingMedia ||= sessionStorage.getItem('rollcall-reverse-search-media') || '';
			sessionStorage.removeItem('rollcall-reverse-search-media');
		} catch { /* Storage is optional. */ }
		const locked = () => { searchRevision++; matches = []; searchStatus = ''; searchBusy = false; };
		window.addEventListener('rollcall-vault-locked', locked); void initialize();
		return () => { scanRevision++; searchRevision++; sourceRevision++; clearTimeout(scanTimer); window.removeEventListener('rollcall-vault-locked', locked); };
	});
</script>

<svelte:head><title>Duplicates · Rollcall</title></svelte:head>
<main>
	{#if auth.loading}<p role="status">Connecting to Rollcall…</p>
	{:else if authRequired}<section class="auth-panel"><h1>Sign in to view Duplicates</h1><form onsubmit={signIn}>{#if auth.configured}<label for="duplicates-password">App password</label><input id="duplicates-password" type="password" bind:value={password} required />{:else}<label for="duplicates-token">API token</label><input id="duplicates-token" type="password" bind:value={token} required />{/if}{#if authError}<p role="alert">{authError}</p>{/if}<button disabled={authBusy}>Sign in</button></form></section>
	{:else}
		<header class="workspace-heading"><h1>Duplicates</h1><p>Find identical files and keep only the copy you want.</p></header>
		<div class="tab-toolbar"><button type="button" disabled={scanning || busy} onclick={startScan}>Scan for duplicates</button><span role="status" title={failedUrls.join('\n')}>{scanStatus}</span></div>
		{#if error}<p role="alert">{error}</p>{/if}{#if message}<p role="status">{message}</p>{/if}
		{#if selected.size}<div class="bulk-bar"><span>{selected.size} selected{selectedBytes ? ` · ${formatBytes(selectedBytes)}` : ''}</span><button class="danger" disabled={busy || scanning} onclick={deleteSelected}>Delete selected</button></div>{/if}
		{#if !groups.length && !scanning}<p class="empty-state">{scanned ? 'No duplicates found.' : 'Run a scan to check for duplicate media.'}</p>{/if}
		{#each groups as group (group.id)}
			{@const markedCount = group.files.filter((file) => selected.has(file.url)).length}
			<section class="dup-group">
				<h2>{group.files.every((file) => file.matchType === 'exact') ? 'Exact duplicates' : 'Possible duplicates'} ({group.files.length})</h2>
				<p>Keeping {group.files.length - markedCount} · Marked for deletion {markedCount}</p>
				<div class="media-grid dup-group-grid">
					{#each group.files as file (file.url)}
						{@const marked = selected.has(file.url)}
						<article class="media-card" class:selected={marked}>
							<label class="duplicate-thumb">
								<input type="checkbox" checked={marked} disabled={busy || scanning} aria-label={`Select ${file.url} for deletion`} onchange={(event) => selectFile(file.url, event.currentTarget.checked)} />
								{#if file.type === 'video'}
									<video src={file.url} preload="metadata" muted playsinline use:hoverPlay></video>
								{:else}
									<img src={file.url} alt="" loading="lazy" />
								{/if}
							</label>
							<p class="duplicate-name">{filename(file.url)}</p>
							{#if typeof file.size === 'number'}<p>{formatBytes(file.size)}</p>{/if}
							<strong>{marked ? 'Marked for deletion' : 'Keeping'}</strong>
							{#if typeof file.similarity === 'number'}
								<p class="dup-similarity">{file.matchType === 'exact' ? 'Exact file match' : `${file.similarity}% visual similarity`}</p>
							{/if}
							<div class="media-row">
								<button class="secondary" type="button" disabled={busy || scanning} onclick={() => keepFile(file, group)}>Keep this one</button>
								<button class="danger" type="button" disabled={busy || scanning} onclick={() => deleteOne(file.url)}>Delete</button>
							</div>
						</article>
					{/each}
				</div>
			</section>
		{/each}
		<section class="reverse-search" aria-labelledby="reverse-search-heading"><h2 id="reverse-search-heading">Reverse image search</h2><p>Search your library and authorized images. Locked Vault items are excluded. Face matches are possible matches, not confirmed identities. The first search may take longer.</p>
			<form class="reverse-form" bind:this={queryForm} onsubmit={submitSearch}><label>Image <input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif" required /></label><label><input name="includeFaces" type="checkbox" value="true" bind:checked={includeFaces} /> Compare faces</label><button disabled={searchBusy}>Search images</button></form><p role="status">{searchStatus}</p>
			{#each matches as match, index (index)}{@const context = matchContext(match.context)}<article class="reverse-result">{#if typeof match.mediaUrl === 'string' && match.mediaUrl.startsWith('/media-files/') && (match.mediaType === 'image' || match.mediaType === 'video')}<button class="reverse-result-preview" type="button" aria-label={`Open matched ${match.mediaType}`} onclick={() => openMatch(match)}><img src={match.mediaUrl.replace(/^\/media-files\//, '/api/media/thumb/')} alt="" loading="lazy" />{#if match.mediaType === 'video'}<span class="reverse-video-badge">▶ Video</span>{/if}</button>{/if}<div class="reverse-result-details">{#if validSource(match.sourceUrl)}<a href={validSource(match.sourceUrl)} target="_blank" rel="noopener noreferrer">{match.sourceUrl}</a>{:else}Invalid source link{/if}<p>{[context.caption, context.date].filter(Boolean).join(' · ')}</p>{#if context.hashtags.length}<p class="reverse-result-tags">{#each context.hashtags as tag (tag)}<span class="tag-chip" title={tag}>{tag}</span>{/each}</p>{/if}<ul>{#each match.evidence || [] as evidence}<li>{evidence.kind === 'exact' ? 'Exact file match' : evidence.kind === 'face' ? 'Possible face match' : 'Visual similarity'}: {Math.round(evidence.score * 100)}% similarity{evidence.region ? `; matched region x ${evidence.region.x}, y ${evidence.region.y}, ${evidence.region.w} × ${evidence.region.h}` : ''}</li>{/each}</ul></div></article>{/each}
			<details bind:open={sourcesOpen} ontoggle={(event) => { if (event.currentTarget.open) void loadSources(); }}><summary>Manage authorized images</summary><p>Add images you have permission to index, along with a link to their source.</p><form class="reverse-form" bind:this={sourceForm} onsubmit={addSource}><label>Image <input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif" required /></label><label>Source URL <input name="sourceUrl" type="url" required /></label><label>Caption <input name="caption" type="text" maxlength="1000" /></label><label>Post date <input name="postedAt" type="date" /></label><label><input name="includeFaces" type="checkbox" value="true" /> Index faces</label><label><input name="authorized" type="checkbox" value="true" required /> I have permission to index this image</label><button disabled={sourceBusy}>Add image</button></form><p role="status">{sourceStatus}</p>{#if !sources.length}<p>No authorized images indexed yet.</p>{/if}{#each sources as source (source.sourceUrl)}<div class="reverse-result">{#if validSource(source.sourceUrl)}<a href={validSource(source.sourceUrl)} target="_blank" rel="noopener noreferrer">{source.sourceUrl}</a>{:else}Invalid source link{/if}<p>{source.context?.caption || ''}</p><button class="secondary" disabled={sourceBusy} onclick={() => revokeSource(source.sourceUrl)}>Revoke and remove</button></div>{/each}</details>
		</section>
	{/if}
</main>
<style>
	.auth-panel form { display:grid; gap:10px; }
	.duplicate-name { overflow-wrap:anywhere; }
	.duplicate-thumb { position:relative; display:block; cursor:pointer; }
	.duplicate-thumb input { position:absolute; z-index:1; top:8px; left:8px; width:20px; height:20px; }
	.duplicate-thumb img, .duplicate-thumb video { display:block; width:100%; aspect-ratio:1; object-fit:cover; }
	.media-row { display:flex; gap:8px; flex-wrap:wrap; }
</style>
