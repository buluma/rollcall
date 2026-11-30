<script>
	import { onMount, tick } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { ApiError, fetchMediaList, getAuthStatus, getStoredToken, isOwnMediaChange, notifyMediaChanged, passwordLogin, requestJson, setStoredToken } from '#lib/rollcall-api.js';
	// Tags this page's media-changed announcements; it reloads its own inbox.
	const MEDIA_CHANGE_SOURCE = Symbol('review');

	/** @typedef {{id: string, name?: string, faceUrl?: string, favorite?: boolean, count?: number, qualityReviewedAt?: number | null}} ReviewPerson */
	/** @typedef {{id: string, name?: string}} PersonName */
	/** @typedef {{id: string, name: string, faceUrl?: string, faceCount: number}} MatchPerson */
	/** @typedef {{personA: MatchPerson, personB: MatchPerson, confidence: number}} DuplicateMatch */
	/** @typedef {{id: string, name?: string, faces?: {cropUrl?: string}[], total?: number}} PersonDetail */
	/** @typedef {{sourceIds: string[], targetId: string, loading: boolean, details: PersonDetail[], error?: string}} MergePlan */
	/** @typedef {import('#lib/rollcall-api.js').MediaFile} InboxFile */

	const PAGE_SIZE = 60;
	let auth = $state({ loading: true, configured: false, authenticated: false });
	let authRequired = $state(false), password = $state(''), token = $state(''), authError = $state('');
	let queue = $state('unknown'), statusFilter = $state('unreviewed');
	let inboxScope = $state('unvaulted'), inboxFilter = $state('unreviewed');
	/** @type {ReviewPerson[]} */
	let people = $state([]);
	/** @type {DuplicateMatch[]} */
	let matches = $state([]);
	/** @type {PersonName[]} */
	let names = $state([]);
	/** @type {InboxFile[]} */
	let inbox = $state([]);
	/** @type {string[]} */
	let favorites = $state([]);
	/** @type {string[]} */
	let selected = $state([]);
	let total = $state(0), inboxTotal = $state(0), targetLabel = $state('');
	let loading = $state(false), busy = $state(false), error = $state(''), message = $state('');
	/** @type {Record<string, string>} */
	let renameDrafts = $state({});
	/** @type {Record<string, string>} */
	let mergeDrafts = $state({});
	/** @type {HTMLDialogElement | undefined} */
	let mergeDialog = $state();
	/** @type {MergePlan | null} */
	let mergePlan = $state(null);
	// Shared by all three queue loaders; a mutation reloads its own queue only
	// while it is still showing, so it can't discard the active queue's response.
	let requestId = 0;
	// Bumped by every preview and by closing the dialog, so a late preview response cannot fill a newer plan.
	let previewRevision = 0;
	let nameChoices = $derived.by(() => {
		/** @type {Map<string, number>} */
		const counts = new Map(), used = new Set();
		for (const person of names) counts.set(person.name || person.id, (counts.get(person.name || person.id) || 0) + 1);
		return names.map((person) => {
			let label = person.name || person.id;
			if (/** @type {number} */ (counts.get(label)) > 1) label = `${label} (${person.id.slice(-6)})`;
			while (used.has(label)) label = `${label} (${person.id})`;
			used.add(label);
			return { ...person, label };
		});
	});

	/** @param {unknown} err */
	function apiError(err) {
		if (err instanceof ApiError && err.status === 401) { authRequired = true; return; }
		error = /** @type {{message?: string} | null | undefined} */ (err)?.message || 'Could not complete the request.';
	}
	async function initialize() {
		const savedToken = getStoredToken();
		if (savedToken) setStoredToken(savedToken);
		try {
			auth = { loading: false, ...(await getAuthStatus()) };
			authRequired = Boolean(auth.configured && !auth.authenticated);
			if (!authRequired) await refresh();
		} catch (err) { auth = { loading: false, configured: false, authenticated: false }; authRequired = true; authError = /** @type {Error} */ (err).message; }
	}
	/** @param {SubmitEvent} event */
	async function signIn(event) {
		event.preventDefault(); authError = '';
		try {
			if (auth.configured) await passwordLogin(password); else setStoredToken(token.trim());
			auth = { loading: false, ...(await getAuthStatus()) };
			authRequired = Boolean(auth.configured && !auth.authenticated);
			if (authRequired) throw new Error('Sign-in was not accepted.');
			password = ''; token = ''; await refresh();
		} catch (err) { authError = /** @type {Error} */ (err).message || 'Sign-in failed.'; }
	}
	async function refreshNames() {
		try { names = (/** @type {{persons?: PersonName[]}} */ (await requestJson('/api/media/persons-names'))).persons || []; }
		catch (err) { apiError(err); }
	}
	async function loadUnknown(reset = true) {
		const id = ++requestId, offset = reset ? 0 : people.length;
		loading = true; error = '';
		if (reset) selected = [];
		try {
			/** @type {{persons?: ReviewPerson[], total?: number}} */
			const data = await requestJson(`/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&unidentified=true&qualityReview=${encodeURIComponent(statusFilter)}&sort=count`);
			if (id !== requestId) return;
			people = reset ? data.persons || [] : [...people, ...(data.persons || [])]; total = data.total ?? people.length;
		} catch (err) { if (id === requestId) apiError(err); }
		finally { if (id === requestId) loading = false; }
	}
	async function loadMatches() {
		const id = ++requestId; loading = true; error = '';
		try { /** @type {{suggestions?: DuplicateMatch[]}} */ const data = await requestJson('/api/media/duplicate-persons'); if (id === requestId) matches = data.suggestions || []; }
		catch (err) { if (id === requestId) apiError(err); }
		finally { if (id === requestId) loading = false; }
	}
	async function loadInbox(reset = true) {
		try { localStorage.setItem('inboxScope', inboxScope); localStorage.setItem('inboxFilter', inboxFilter); } catch { /* Storage is optional. */ }
		const id = ++requestId; loading = true; error = '';
		try {
			const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(reset ? 0 : inbox.length), inbox: inboxFilter, vault: inboxScope });
			// Favorites only decorate the cards; failing to load them must not empty the inbox.
			const [data, favoriteData] = await Promise.all([fetchMediaList(params), /** @type {Promise<{favorites?: string[]} | null>} */ (requestJson('/api/media/favorites').catch(() => null))]);
			if (id !== requestId) return;
			inbox = reset ? data.files || [] : [...inbox, ...(data.files || [])]; inboxTotal = data.total ?? inbox.length; if (favoriteData) favorites = favoriteData.favorites || [];
		} catch (err) {
			if (id !== requestId) return;
			// Never leave previously unlocked Vault cards visible after a locked response.
			inbox = []; inboxTotal = 0;
			if (/vault locked/i.test(/** @type {Error} */ (err).message)) error = 'Vault locked. Unlock it from Vault, then return to Inbox.';
			else apiError(err);
		}
		finally { if (id === requestId) loading = false; }
	}
	async function refresh() {
		if (queue === 'inbox') return loadInbox();
		await Promise.all([refreshNames(), queue === 'matches' ? loadMatches() : loadUnknown()]);
	}
	/** @param {string} next */
	function selectQueue(next) {
		queue = next; selected = []; error = ''; message = '';
		const url = new URL(window.location.href); url.searchParams.set('queue', next);
		window.history.replaceState(null, '', url); void refresh();
	}
	/** @param {ReviewPerson} person */
	async function markPerson(person) {
		busy = true; error = '';
		try { await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}/quality-review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewed: !person.qualityReviewedAt }) }); window.dispatchEvent(new Event('inbox-reviewed')); if (queue === 'unknown') await loadUnknown(); }
		catch (err) { apiError(err); } finally { busy = false; }
	}
	/** @param {ReviewPerson} person */
	async function renamePerson(person) {
		const name = (renameDrafts[person.id] || '').trim(); if (!name) return;
		busy = true;
		try { await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }); await refresh(); window.dispatchEvent(new Event('inbox-reviewed')); }
		catch (err) { apiError(err); } finally { busy = false; }
	}
	/** @param {ReviewPerson} person */
	async function togglePersonFavorite(person) {
		try {
			/** @type {{favorite?: boolean}} */
			const result = await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ favorite: true }) });
			people = people.map((item) => item.id === person.id ? { ...item, favorite: result.favorite } : item);
		} catch (err) { apiError(err); }
	}
	/** @param {string[]} sourceIds @param {string | undefined} targetId */
	async function previewMerge(sourceIds, targetId) {
		if (!targetId || sourceIds.includes(targetId) || !sourceIds.length) { error = 'Choose a different existing person as the merge target.'; return; }
		const revision = ++previewRevision;
		mergePlan = { sourceIds, targetId, loading: true, details: [] }; await tick(); /** @type {HTMLDialogElement} */ (mergeDialog).showModal();
		try { /** @type {PersonDetail[]} */ const details = await Promise.all([targetId, ...sourceIds].map((id) => requestJson(`/api/media/persons/${encodeURIComponent(id)}?limit=1`))); if (mergePlan && revision === previewRevision) mergePlan = { ...mergePlan, loading: false, details }; }
		catch (err) { if (mergePlan && revision === previewRevision) mergePlan = { ...mergePlan, loading: false, error: /** @type {Error} */ (err).message }; }
	}
	async function confirmMerge() {
		if (!mergePlan?.details?.length) return;
		busy = true; let completed = 0, failure = '';
		const plan = mergePlan;
		try {
			for (const id of plan.sourceIds) { await requestJson(`/api/media/persons/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mergeInto: plan.targetId }) }); completed++; }
			message = `Merged ${completed} people.`;
		} catch (err) { failure = `${completed} of ${plan.sourceIds.length} completed. ${/** @type {Error} */ (err).message}`; }
		finally { /** @type {HTMLDialogElement} */ (mergeDialog).close(); mergePlan = null; busy = false; await refresh(); if (failure) error = failure; window.dispatchEvent(new Event('inbox-reviewed')); }
	}
	/** @param {string[]} ids */
	async function deletePeople(ids) {
		if (!ids.length || !window.confirm(`Delete ${ids.length} selected people? This cannot be undone.`)) return;
		busy = true; let completed = 0, failure = '';
		try { for (const id of ids) { await requestJson(`/api/media/persons/${encodeURIComponent(id)}`, { method: 'DELETE' }); completed++; } message = `Deleted ${completed} people.`; }
		catch (err) { failure = `${completed} of ${ids.length} completed. ${/** @type {Error} */ (err).message}`; }
		finally { busy = false; await refresh(); if (failure) error = failure; window.dispatchEvent(new Event('inbox-reviewed')); }
	}
	/** @param {DuplicateMatch} match */
	async function dismissMatch(match) {
		busy = true;
		try { await requestJson('/api/media/duplicate-persons/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personAId: match.personA.id, personBId: match.personB.id }) }); if (queue === 'matches') await loadMatches(); }
		catch (err) { apiError(err); } finally { busy = false; }
	}
	/** @param {string[]} urls @param {boolean} reviewed */
	async function reviewInbox(urls, reviewed) {
		if (!urls.length || busy) return; busy = true;
		try {
			for (let offset = 0; offset < urls.length; offset += 500) await requestJson('/api/media/inbox/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: urls.slice(offset, offset + 500), reviewed }) });
			window.dispatchEvent(new Event('inbox-reviewed')); if (queue === 'inbox') await loadInbox();
		} catch (err) { apiError(err); } finally { busy = false; }
	}
	/** @param {InboxFile} file */
	function openMedia(file) {
		openViewer(inbox, inbox.findIndex((item) => item.url === file.url), {
			favorite: { isFavorite: (/** @type {string} */ url) => favorites.includes(url), onToggleFavorite: toggleFavorite },
			delete: { onDelete: deleteMedia }
		});
	}
	/** @param {string} url */
	async function toggleFavorite(url) {
		try {
			/** @type {{favorited?: boolean}} */
			const result = await requestJson('/api/media/favorites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
			favorites = result.favorited ? [...new Set([...favorites, url])] : favorites.filter((item) => item !== url);
			return true;
		} catch (err) { apiError(err); return false; }
	}
	/** @param {string} url */
	async function deleteMedia(url) {
		if (!window.confirm(`Delete "${url.split('/').pop()}"? This removes the file from disk and cannot be undone.`)) return false;
		try { await requestJson('/api/media/media', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) }); notifyMediaChanged(MEDIA_CHANGE_SOURCE); window.dispatchEvent(new Event('inbox-reviewed')); await loadInbox(); return true; }
		catch (err) { apiError(err); return false; }
	}
	onMount(() => {
		try {
			const savedScope = localStorage.getItem('inboxScope'), savedFilter = localStorage.getItem('inboxFilter');
			if (savedScope && ['unvaulted', 'vaulted'].includes(savedScope)) inboxScope = savedScope;
			if (savedFilter && ['unreviewed', 'reviewed', 'all'].includes(savedFilter)) inboxFilter = savedFilter;
		} catch { /* Storage is optional. */ }
		const requested = new URLSearchParams(window.location.search).get('queue');
		if (requested && ['unknown', 'matches', 'inbox'].includes(requested)) queue = requested;
		const locked = () => { if (inboxScope === 'vaulted') { requestId++; inbox = []; inboxTotal = 0; loading = false; error = 'Vault locked. Unlock it from Vault, then return to Inbox.'; } };
		const mediaChanged = (/** @type {Event} */ event) => { if (!isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) void refresh(); };
		window.addEventListener('rollcall-vault-locked', locked); window.addEventListener('rollcall-media-changed', mediaChanged); void initialize();
		return () => { requestId++; window.removeEventListener('rollcall-vault-locked', locked); window.removeEventListener('rollcall-media-changed', mediaChanged); };
	});
</script>

<svelte:head><title>Review · Rollcall</title></svelte:head>
<main>
	{#if auth.loading}<p role="status">Connecting to Rollcall…</p>
	{:else if authRequired}
		<section class="auth-panel library-auth-panel"><h1>Sign in to Review</h1><form onsubmit={signIn}>
			{#if auth.configured}<label for="review-password">App password</label><input id="review-password" type="password" bind:value={password} required />
			{:else}<label for="review-token">API token</label><input id="review-token" type="password" bind:value={token} required />{/if}
			{#if authError}<p role="alert">{authError}</p>{/if}<button class="primary-action">Sign in</button>
		</form></section>
	{:else}
		<header class="workspace-heading"><h1>Review</h1><p>Review new media, unknown people, and possible matches.</p></header>
		<nav class="review-tabs" aria-label="Review queues">
			{#each [{id:'inbox',label:'New media'}, {id:'unknown',label:'Unknown people'}, {id:'matches',label:'Possible matches'}] as item (item.id)}<button type="button" aria-pressed={queue === item.id} onclick={() => selectQueue(item.id)}>{item.label}</button>{/each}
		</nav>
		{#if error}<p role="alert">{error}</p>{/if}{#if message}<p role="status">{message}</p>{/if}
		{#if queue === 'unknown'}
			<section class="review-header"><div class="review-header-text"><h2>Unknown people</h2><p>Name people, mark them reviewed, or merge them into someone you know.</p></div><div class="review-header-controls"><select aria-label="Unknown person review status" value={statusFilter} onchange={(event) => { statusFilter = event.currentTarget.value; void loadUnknown(); }}><option value="unreviewed">Unreviewed people</option><option value="reviewed">Reviewed people</option><option value="all">All unknown people</option></select><button type="button" class="secondary" disabled={busy} onclick={refresh}>Refresh</button></div></section>
			<div class="review-bulk-actions"><label><input type="checkbox" checked={people.length > 0 && selected.length === people.length} disabled={busy || !people.length} onchange={(event) => (selected = event.currentTarget.checked ? people.map((person) => person.id) : [])} /> Select displayed</label><span>{selected.length} selected</span><input list="review-person-options" placeholder="Merge into person" aria-label="Bulk merge target" bind:value={targetLabel} /><button disabled={busy || !selected.length} onclick={() => previewMerge(selected, nameChoices.find((item) => item.label === targetLabel)?.id)}>Merge selected</button><button class="danger" disabled={busy || !selected.length} onclick={() => deletePeople(selected)}>Delete selected</button></div>
			{#if !loading && !people.length}
				<p class="empty-state">No people match this review filter.{statusFilter === 'all' ? '' : ' Try All unknown people to see the full queue.'}</p>
				{#if statusFilter !== 'all'}<div class="empty-state-actions"><button type="button" onclick={() => { statusFilter = 'all'; void loadUnknown(); }}>Show all unknown people</button></div>{/if}
			{:else if people.length}<p class="review-count" role="status">{total} {total === 1 ? 'person' : 'people'} to review</p>{/if}
			<section class="persons-grid" aria-label="Unknown people">{#each people as person (person.id)}<article class="person-card">
				<label class="review-select"><input type="checkbox" checked={selected.includes(person.id)} disabled={busy} onchange={(event) => (selected = event.currentTarget.checked ? [...selected, person.id] : selected.filter((id) => id !== person.id))} /> Select</label>
				<div class="review-photo"><a href={`/person/${encodeURIComponent(person.id)}`} aria-label={`View ${person.name || person.id}`}>{#if person.faceUrl}<img src={person.faceUrl} alt="" loading="lazy" />{/if}</a><button class="review-favorite" type="button" aria-pressed={Boolean(person.favorite)} aria-label={person.favorite ? 'Remove from favorites' : 'Add to favorites'} onclick={() => togglePersonFavorite(person)}>{person.favorite ? '★' : '☆'}</button></div>
				<a class="review-person-name" href={`/person/${encodeURIComponent(person.id)}`}>{person.name || person.id}</a>
				<p class="review-face-count">{person.count ?? 0} faces</p>
				<div class="review-field"><label for={`rename-${person.id}`}>Name</label><div class="review-input-row"><input id={`rename-${person.id}`} value={renameDrafts[person.id] || ''} oninput={(event) => (renameDrafts[person.id] = event.currentTarget.value)} onkeydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void renamePerson(person); } else if (event.key === 'Escape') renameDrafts[person.id] = ''; }} /><button class="secondary" disabled={busy} onclick={() => renamePerson(person)}>Rename</button></div></div>
				<div class="review-field"><label for={`merge-${person.id}`}>Merge into</label><div class="review-input-row"><input id={`merge-${person.id}`} list="review-person-options" value={mergeDrafts[person.id] || ''} oninput={(event) => (mergeDrafts[person.id] = event.currentTarget.value)} /><button class="secondary" disabled={busy} onclick={() => previewMerge([person.id], nameChoices.find((item) => item.label === mergeDrafts[person.id])?.id)}>Preview</button></div></div>
				<div class="review-card-actions"><button disabled={busy} onclick={() => markPerson(person)}>{person.qualityReviewedAt ? 'Mark unreviewed' : 'Mark reviewed'}</button><button class="danger" disabled={busy} onclick={() => deletePeople([person.id])}>Delete</button></div>
			</article>{/each}</section>
			{#if people.length < total}<button class="load-more" disabled={loading || busy} onclick={() => loadUnknown(false)}>Load more unknown people</button>{/if}
		{:else if queue === 'matches'}
			<section class="review-header"><div><h2>Possible matches</h2><p>Compare people before merging them.</p></div><button disabled={busy} onclick={loadMatches}>Refresh</button></section>
			{#if !loading && !matches.length}<p class="empty-state">No possible matches need review.</p>{/if}
			{#each matches as match (`${match.personA.id}:${match.personB.id}`)}<div class="duplicate-suggestion-row">{#if match.personA.faceUrl}<img src={match.personA.faceUrl} alt="" />{/if}{#if match.personB.faceUrl}<img src={match.personB.faceUrl} alt="" />{/if}<span>{match.personA.name} ↔ {match.personB.name}</span><span>{Math.round(match.confidence * 100)}% match · {match.personA.faceCount} vs {match.personB.faceCount} faces</span><button disabled={busy} onclick={() => previewMerge([match.personB.id], match.personA.id)}>Keep {match.personA.name}</button><button disabled={busy} onclick={() => previewMerge([match.personA.id], match.personB.id)}>Keep {match.personB.name}</button><button disabled={busy} onclick={() => dismissMatch(match)}>Keep separate</button></div>{/each}
		{:else}
			<section class="toolbar"><h2>New media inbox</h2><select aria-label="Inbox media scope" value={inboxScope} onchange={(event) => { inboxScope = event.currentTarget.value; void loadInbox(); }}><option value="unvaulted">Library</option><option value="vaulted">Vault</option></select><select aria-label="Inbox review status" value={inboxFilter} onchange={(event) => { inboxFilter = event.currentTarget.value; void loadInbox(); }}><option value="unreviewed">Unreviewed</option><option value="reviewed">Reviewed</option><option value="all">All arrivals</option></select><button disabled={loading || busy} onclick={() => loadInbox()}>Refresh</button><button disabled={busy || !inbox.some((file) => !file.inboxReviewedAt)} onclick={() => reviewInbox(inbox.filter((file) => !file.inboxReviewedAt).map((file) => file.url), true)}>Mark displayed items reviewed</button></section>
			<p>Newest arrivals first. Opening media does not mark it reviewed.</p><p role="status">{inboxTotal ? `${inboxTotal} ${inboxFilter === 'unreviewed' ? 'unreviewed ' : ''}arrival${inboxTotal === 1 ? '' : 's'}` : loading ? '' : `No ${inboxFilter === 'unreviewed' ? 'unreviewed ' : ''}arrivals in this scope.`}</p>
			<section class="media-grid" aria-label="New media">{#each inbox as file (file.url)}<article class="media-card"><button class="media-thumb" onclick={() => openMedia(file)} aria-label={`Open ${file.url.split('/').pop()}`}>{#if file.type === 'video'}<video src={file.url} preload="metadata" muted playsinline></video>{:else}<img src={file.url.replace(/^\/media-files\//, '/api/media/thumb/')} alt="" loading="lazy" />{/if}</button><p>{file.provenance?.arrivalBasis === 'discovered' ? 'Discovered' : 'Arrived'} {new Date(/** @type {number} */ (file.provenance?.arrivedAt) * 1000).toLocaleDateString()}</p><button disabled={busy} onclick={() => reviewInbox([file.url], !file.inboxReviewedAt)}>{file.inboxReviewedAt ? 'Mark unreviewed' : 'Mark reviewed'}</button></article>{/each}</section>
			{#if inbox.length < inboxTotal}<button class="load-more" disabled={loading || busy} onclick={() => loadInbox(false)}>Load more arrivals</button>{/if}
		{/if}
		{#if loading}<p role="status">Loading…</p>{/if}
		<datalist id="review-person-options">{#each nameChoices as person (person.id)}<option value={person.label}></option>{/each}</datalist>
		<dialog class="merge-preview" bind:this={mergeDialog} oncancel={(event) => { if (busy) event.preventDefault(); }} onclose={() => { previewRevision++; mergePlan = null; }}><h2>Preview person merge</h2>{#if mergePlan?.loading}<p>Loading faces and merge impact…</p>{:else if mergePlan?.error}<p role="alert">{mergePlan.error}</p>{:else if mergePlan?.details?.length}<p>Source people will be removed. The target keeps its name and identity, receives their faces and combines media links without deleting files. This cannot be undone.</p><div class="merge-preview-people">{#each mergePlan.details as person, index (person.id)}<section><h3>{index === 0 ? 'Keep' : 'Merge'}: {person.name || person.id}</h3><p>{person.faces?.length || 0} faces · {person.total || 0} media items</p><div class="merge-preview-faces">{#each (person.faces || []).slice(0, 12) as face}{#if face.cropUrl}<img src={face.cropUrl} alt="" />{/if}{/each}</div></section>{/each}</div>{/if}<div class="merge-preview-actions"><button disabled={busy} onclick={() => /** @type {HTMLDialogElement} */ (mergeDialog).close()}>Cancel</button><button disabled={busy || !mergePlan?.details?.length} onclick={confirmMerge}>Confirm merge</button></div></dialog>
	{/if}
</main>
<style>
	.review-tabs { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0; }
	.review-tabs button { background:var(--card-bg); border-color:var(--border); color:var(--text); }
	.review-tabs button[aria-pressed='true'] { background:var(--accent); border-color:var(--accent); color:#fff; }
	.review-header { flex-wrap:wrap; align-items:center; }
	.review-header-text { flex:1 1 300px; }
	.review-header-controls { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
	.review-input-row input { min-height:40px; padding:8px; border:1px solid var(--border); border-radius:6px; background:var(--bg); color:var(--text); }
	/* Same look as the person page's gallery selects; background-color, not the
	   shorthand, so the global chevron background-image survives. */
	.review-header-controls select, .toolbar select { min-height:38px; max-width:100%; padding-top:8px; padding-bottom:8px; border:1px solid var(--border); border-radius:8px; background-color:var(--card-bg); color:var(--text); font-size:12px; cursor:pointer; }
	.review-header-controls select:hover, .toolbar select:hover { border-color:var(--muted); }
	.review-header-controls select option, .toolbar select option { background:var(--card-bg); color:var(--text); }
	.review-bulk-actions input[list] { min-height:38px; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background-color:var(--card-bg); color:var(--text); font-size:12px; }
	.review-bulk-actions input[list]:hover { border-color:var(--muted); }
	.person-card { display:flex; flex-direction:column; gap:8px; padding:12px; }
	.review-select { display:flex; align-items:center; gap:8px; }
	.review-photo { position:relative; }
	.review-photo a { display:block; }
	.review-photo img { display:block; width:100%; aspect-ratio:1; max-height:220px; object-fit:cover; }
	.review-favorite { position:absolute; top:8px; right:8px; width:40px; height:40px; padding:0; border:0; border-radius:50%; background:rgba(0,0,0,.72); color:#fff; font-size:18px; }
	.review-favorite[aria-pressed='true'] { color:var(--favorite-on-dark); }
	.review-person-name { color:var(--text); font-weight:600; overflow-wrap:anywhere; }
	.review-face-count { margin:0; color:var(--muted); font-size:12px; }
	.review-field { display:grid; gap:4px; font-size:12px; color:var(--muted); }
	.review-input-row { display:flex; gap:6px; align-items:stretch; }
	.review-input-row input { width:0; flex:1 1 auto; }
	.review-input-row button { flex:0 0 auto; }
	.review-card-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top:auto; }
	.review-card-actions button { flex:1 1 auto; }
	.library-auth-panel form { display:grid; gap:10px; }
</style>
