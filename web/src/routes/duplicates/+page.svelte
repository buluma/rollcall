<script>
	// @ts-nocheck
	import { onMount } from 'svelte';
	import { ApiError, getAuthStatus, getStoredToken, notifyMediaChanged, passwordLogin, requestJson, setStoredToken } from '#lib/rollcall-api.js';

	let auth = $state({ loading: true, configured: false, authenticated: false });
	let authRequired = $state(false), password = $state(''), token = $state(''), authError = $state(''), authBusy = $state(false);
	let groups = $state([]), selected = $state([]), scanned = $state(false), scanning = $state(false), scanStatus = $state(''), failedUrls = $state([]), scanAt;
	let scanTimer, scanRevision = 0, searchRevision = 0, sourceRevision = 0;
	let error = $state(''), message = $state(''), busy = $state(false);
	let searchBusy = $state(false), searchStatus = $state(''), matches = $state([]), includeFaces = $state(false), sourcesOpen = $state(false), sources = $state([]), sourceStatus = $state(''), sourceBusy = $state(false);
	let queryForm = $state(), sourceForm = $state();
	let pendingMedia = '';
	let selectedBytes = $derived(groups.flatMap((group) => group.files).filter((file) => selected.includes(file.url)).reduce((sum, file) => sum + (Number(file.size) || 0), 0));

	function handleError(err) {
		if (err instanceof ApiError && err.status === 401) { authRequired = true; return; }
		error = err?.message || 'Could not complete the request.';
	}
	// Muted preview while hovering a video, as the legacy grid did. Skipped for
	// reduced motion; the token stops a play() that settles after mouseleave
	// from restarting a card the pointer has already left.
	function hoverPlay(video) {
		let token = 0;
		const enter = () => {
			if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
			const current = ++token;
			video.muted = true;
			video.play().then(() => { if (current !== token) video.pause(); }).catch(() => { /* Not playable yet; keep the poster frame. */ });
		};
		const leave = () => { token++; video.pause(); video.currentTime = 0; };
		video.addEventListener('mouseenter', enter);
		video.addEventListener('mouseleave', leave);
		return { destroy: () => { video.removeEventListener('mouseenter', enter); video.removeEventListener('mouseleave', leave); } };
	}
	function formatBytes(bytes) {
		if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
		const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
		return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
	}
	function resetSelections(nextGroups) {
		selected = nextGroups.flatMap((group) => group.files.every((file) => file.matchType === 'exact') ? group.files.slice(1).map((file) => file.url) : []);
	}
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
		else { scanned = false; groups = []; selected = []; scanAt = undefined; scanStatus = ''; failedUrls = []; }
	}
	async function loadScan() {
		const revision = ++scanRevision;
		try { const data = await requestJson('/api/media/duplicates/status'); if (revision === scanRevision) applyScan(data); }
		catch (err) { if (revision === scanRevision) { scanning = false; scanStatus = `Could not load duplicate scan: ${err.message}`; handleError(err); } }
	}
	async function startScan() {
		if (scanning || busy) return;
		const revision = ++scanRevision; scanning = true; scanStatus = 'Scanning…'; groups = []; selected = []; scanned = false; scanAt = undefined; error = '';
		try { const data = await requestJson('/api/media/duplicates/scan', { method: 'POST' }); if (revision !== scanRevision) return; applyScan(data); await loadScan(); }
		catch (err) { if (revision === scanRevision) { scanning = false; scanStatus = `Scan failed: ${err.message}`; handleError(err); } }
	}
	function selectFile(url, checked) { selected = checked ? [...new Set([...selected, url])] : selected.filter((item) => item !== url); }
	function keepFile(file, group) {
		const ids = new Set(group.files.map((item) => item.url));
		selected = [...selected.filter((url) => !ids.has(url)), ...group.files.filter((item) => item.url !== file.url).map((item) => item.url)];
	}
	function removeDeleted(urls, keepUrls = []) {
		const deleted = new Set(urls);
		groups = groups.map((group) => ({ ...group, files: group.files.filter((file) => !deleted.has(file.url)) })).filter((group) => group.files.length > 1 || group.files.some((file) => keepUrls.includes(file.url)));
	}
	async function deleteOne(url) {
		if (!window.confirm(`Delete "${url.split('/').pop() || url}"? This removes the file from disk and cannot be undone.`)) return;
		busy = true; error = '';
		try { await requestJson('/api/media/media', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) }); notifyMediaChanged(); removeDeleted([url]); selected = selected.filter((item) => item !== url && groups.some((group) => group.files.some((file) => file.url === item))); }
		catch (err) { handleError(err); } finally { busy = false; }
	}
	async function deleteSelected() {
		const urls = [...selected];
		if (!urls.length || !window.confirm(`Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? This removes them from disk and cannot be undone.`)) return;
		busy = true; error = '';
		try {
			const result = await requestJson('/api/media/batch', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls }) });
			const byUrl = new Map((result.results || []).map((item) => [item.url, item]));
			const deleted = Array.isArray(result.results) ? urls.filter((url) => byUrl.get(url)?.ok) : result.deleted === urls.length ? urls : [];
			const failed = urls.filter((url) => !deleted.includes(url));
			if (deleted.length) notifyMediaChanged();
			removeDeleted(deleted, failed); selected = failed;
			if (failed.length) error = `${failed.length} file${failed.length === 1 ? '' : 's'} could not be deleted and remain selected.`;
			else message = `Deleted ${deleted.length} file${deleted.length === 1 ? '' : 's'}.`;
		} catch (err) { handleError(err); } finally { busy = false; }
	}
	async function initialize() {
		const saved = getStoredToken(); if (saved) setStoredToken(saved);
		try { auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (!authRequired) { await loadScan(); if (!authRequired) void searchPendingMedia(); } }
		catch (err) { auth = { loading: false, configured: false, authenticated: false }; authRequired = true; authError = err.message; }
	}
	async function signIn(event) {
		event.preventDefault(); authBusy = true; authError = '';
		try { if (auth.configured) await passwordLogin(password); else setStoredToken(token.trim()); auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (authRequired) throw new Error('Sign-in was not accepted.'); password = ''; token = ''; await loadScan(); if (!authRequired) void searchPendingMedia(); }
		catch (err) { authError = err.message || 'Sign-in failed.'; } finally { authBusy = false; }
	}
	function validSource(url) {
		try { const parsed = new URL(url, window.location.origin); return ['http:', 'https:'].includes(parsed.protocol) && (!url.startsWith('/') || (parsed.origin === window.location.origin && parsed.pathname.startsWith('/media-files/'))) ? parsed.href : ''; }
		catch { return ''; }
	}
	async function ensureMediaHelpers() {
		if (!window.__rollcallDetailHelpers) window.__rollcallDetailHelpers = (async () => { for (const src of ['/common.js', '/lightbox.js']) await new Promise((resolve, reject) => { const script = document.createElement('script'); script.src = src; script.onload = resolve; script.onerror = reject; document.body.appendChild(script); }); })();
		await window.__rollcallDetailHelpers;
	}
	async function openMatch(match) {
		try { await ensureMediaHelpers(); window.openLightbox([{ url: match.mediaUrl, type: match.mediaType, sourceUrl: match.sourceUrl }], 0); }
		catch { error = 'Could not open the media viewer.'; }
	}
	async function runSearch(body) {
		const revision = ++searchRevision; searchBusy = true; matches = []; searchStatus = 'Searching…';
		try {
			const data = await requestJson('/api/media/reverse-search', { method: 'POST', body });
			if (revision !== searchRevision) return;
			matches = data.matches || [];
			searchStatus = matches.length ? `${matches.length} matches found.` : data.indexedCount === 0 ? 'No images are indexed yet. Add an authorized image under Manage authorized images.' : 'No matches found.';
			if (data.skippedCount) searchStatus += ` ${data.skippedCount} library items could not be searched.`;
		} catch (err) { if (revision === searchRevision) { searchStatus = err.message; if (err instanceof ApiError && err.status === 401) authRequired = true; } }
		finally { if (revision === searchRevision) searchBusy = false; }
	}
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
		} catch (err) { if (revision === searchRevision) { searchStatus = err.message; searchBusy = false; } }
	}
	async function loadSources() {
		const revision = ++sourceRevision;
		try { const data = await requestJson('/api/media/reverse-search/sources'); if (revision === sourceRevision) sources = data.sources || []; }
		catch (err) { if (revision === sourceRevision) sourceStatus = err.message; }
	}
	async function addSource(event) {
		event.preventDefault(); sourceBusy = true; sourceStatus = 'Indexing…';
		try { await requestJson('/api/media/reverse-search/sources', { method: 'POST', body: new FormData(sourceForm) }); sourceForm.reset(); await loadSources(); sourceStatus = 'Image added to the index.'; }
		catch (err) { sourceStatus = err.message; } finally { sourceBusy = false; }
	}
	async function revokeSource(sourceUrl) {
		sourceBusy = true;
		try { await requestJson('/api/media/reverse-search/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceUrl }) }); searchRevision++; matches = []; searchStatus = ''; searchBusy = false; await loadSources(); sourceStatus = 'Authorization revoked and image removed from the index.'; }
		catch (err) { sourceStatus = err.message; } finally { sourceBusy = false; }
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
		{#if selected.length}<div class="bulk-bar"><span>{selected.length} selected{selectedBytes ? ` · ${formatBytes(selectedBytes)}` : ''}</span><button class="danger" disabled={busy || scanning} onclick={deleteSelected}>Delete selected</button></div>{/if}
		{#if !groups.length && !scanning}<p class="empty-state">{scanned ? 'No duplicates found.' : 'Run a scan to check for duplicate media.'}</p>{/if}
		{#each groups as group (group.id)}<section class="dup-group"><h2>{group.files.every((file) => file.matchType === 'exact') ? 'Exact duplicates' : 'Possible duplicates'} ({group.files.length})</h2><div class="media-grid dup-group-grid">{#each group.files as file (file.url)}<article class="media-card" class:selected={selected.includes(file.url)}><label class="duplicate-thumb"><input type="checkbox" checked={selected.includes(file.url)} disabled={busy || scanning} aria-label={`Select ${file.url} for deletion`} onchange={(event) => selectFile(file.url, event.currentTarget.checked)} />{#if file.type === 'video'}<video src={file.url} preload="metadata" muted playsinline use:hoverPlay></video>{:else}<img src={file.url} alt="" loading="lazy" />{/if}</label>{#if typeof file.similarity === 'number'}<p class="dup-similarity">{file.matchType === 'exact' ? 'Exact file match' : `${file.similarity}% visual similarity`}</p>{/if}<div class="media-row"><button class="secondary" type="button" disabled={busy || scanning} onclick={() => keepFile(file, group)}>Keep this one</button><button class="danger" type="button" disabled={busy || scanning} onclick={() => deleteOne(file.url)}>Delete</button></div></article>{/each}</div></section>{/each}
		<section class="reverse-search" aria-labelledby="reverse-search-heading"><h2 id="reverse-search-heading">Reverse image search</h2><p>Search your library and authorized images. Locked Vault items are excluded. Face matches are possible matches, not confirmed identities. The first search may take longer.</p>
			<form class="reverse-form" bind:this={queryForm} onsubmit={submitSearch}><label>Image <input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif" required /></label><label><input name="includeFaces" type="checkbox" value="true" bind:checked={includeFaces} /> Compare faces</label><button disabled={searchBusy}>Search images</button></form><p role="status">{searchStatus}</p>
			{#each matches as match, index (index)}<article class="reverse-result">{#if typeof match.mediaUrl === 'string' && match.mediaUrl.startsWith('/media-files/') && ['image', 'video'].includes(match.mediaType)}<button class="reverse-result-preview" type="button" aria-label={`Open matched ${match.mediaType}`} onclick={() => openMatch(match)}><img src={match.mediaUrl.replace(/^\/media-files\//, '/api/media/thumb/')} alt="" loading="lazy" />{#if match.mediaType === 'video'}<span class="reverse-video-badge">▶ Video</span>{/if}</button>{/if}<div class="reverse-result-details">{#if validSource(match.sourceUrl)}<a href={validSource(match.sourceUrl)} target="_blank" rel="noopener noreferrer">{match.sourceUrl}</a>{:else}Invalid source link{/if}<p>{[match.context?.caption, match.context?.postedAt].filter(Boolean).join(' · ')}</p><ul>{#each match.evidence || [] as evidence}<li>{evidence.kind === 'exact' ? 'Exact file match' : evidence.kind === 'face' ? 'Possible face match' : 'Visual similarity'}: {Math.round(evidence.score * 100)}% similarity{evidence.region ? `; matched region x ${evidence.region.x}, y ${evidence.region.y}, ${evidence.region.w} × ${evidence.region.h}` : ''}</li>{/each}</ul></div></article>{/each}
			<details bind:open={sourcesOpen} ontoggle={(event) => { if (event.currentTarget.open) void loadSources(); }}><summary>Manage authorized images</summary><p>Add images you have permission to index, along with a link to their source.</p><form class="reverse-form" bind:this={sourceForm} onsubmit={addSource}><label>Image <input name="image" type="file" accept="image/jpeg,image/png,image/webp,image/gif" required /></label><label>Source URL <input name="sourceUrl" type="url" required /></label><label>Caption <input name="caption" type="text" maxlength="1000" /></label><label>Post date <input name="postedAt" type="date" /></label><label><input name="includeFaces" type="checkbox" value="true" /> Index faces</label><label><input name="authorized" type="checkbox" value="true" required /> I have permission to index this image</label><button disabled={sourceBusy}>Add image</button></form><p role="status">{sourceStatus}</p>{#if !sources.length}<p>No authorized images indexed yet.</p>{/if}{#each sources as source (source.sourceUrl)}<div class="reverse-result">{#if validSource(source.sourceUrl)}<a href={validSource(source.sourceUrl)} target="_blank" rel="noopener noreferrer">{source.sourceUrl}</a>{:else}Invalid source link{/if}<p>{source.context?.caption || ''}</p><button class="secondary" disabled={sourceBusy} onclick={() => revokeSource(source.sourceUrl)}>Revoke and remove</button></div>{/each}</details>
		</section>
	{/if}
</main>
<style>
	.auth-panel form { display:grid; gap:10px; }
	.duplicate-thumb { position:relative; display:block; cursor:pointer; }
	.duplicate-thumb input { position:absolute; z-index:1; top:8px; left:8px; width:20px; height:20px; }
	.duplicate-thumb img, .duplicate-thumb video { display:block; width:100%; aspect-ratio:1; object-fit:cover; }
	.media-row { display:flex; gap:8px; flex-wrap:wrap; }
</style>
