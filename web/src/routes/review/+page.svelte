<script>
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import ProfileRecovery from '#lib/ProfileRecovery.svelte';
	import MatchEvidence from '#lib/MatchEvidence.svelte';
	import { deleteWarning } from '#lib/delete-warning.js';
	import { cardPicture } from '#lib/media-format.js';
	import MixedGroup from '#lib/MixedGroup.svelte';
	import MergePreviewDialog from '#lib/MergePreviewDialog.svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import VaultUnlock from '#lib/VaultUnlock.svelte';
	import { exactPerson, personLabel } from '#lib/person-picker.js';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { ApiError, fetchMediaList, getAuthStatus, getStoredToken, isOwnMediaChange, isVaultLocked, notifyMediaChanged, passwordLogin, requestJson, setStoredToken } from '#lib/rollcall-api.js';
	// Tags this page's media-changed announcements; it reloads its own inbox.
	const MEDIA_CHANGE_SOURCE = Symbol('review');

	/** @typedef {{id: string, slug?: string | null, name?: string, faceUrl?: string, favorite?: boolean, count?: number, qualityReviewedAt?: number | null}} ReviewPerson */
	/** @typedef {{id: string, name?: string, faceUrl?: string | null, count?: number}} PersonName */
	/** @typedef {{id: string, name: string, faceUrl?: string, faceCount: number}} MatchPerson */
	/** @typedef {{personA: MatchPerson, personB: MatchPerson, confidence: number}} DuplicateMatch */
	/** @typedef {import('svelte').ComponentProps<typeof MixedGroup>['group']} MixedGroupResult */
	/** @typedef {import('#lib/rollcall-api.js').MediaFile} InboxFile */

	const PAGE_SIZE = 60;
	let auth = $state({ loading: true, configured: false, authenticated: false });
	let authRequired = $state(false), password = $state(''), token = $state(''), authError = $state('');
	// Review opens on New media; ?queue= picks another.
	let queue = $state('inbox'), statusFilter = $state('unreviewed');
	let inboxScope = $state('unvaulted'), inboxFilter = $state('unreviewed');
	/** @type {ReviewPerson[]} */
	let people = $state([]);
	/** @type {DuplicateMatch[]} */
	let matches = $state([]);
	let matchesCapped = $state(false);
	/** @type {MixedGroupResult[]} */
	let mixedGroups = $state.raw([]);
	let mixedTotal = $state(0);
	/** @type {PersonName[]} */
	let names = $state([]);
	/** @type {InboxFile[]} */
	let inbox = $state([]);
	// The Vault Inbox cannot be read, which says nothing about whether it is empty.
	let inboxLocked = $state(false);
	let eligibleUrls = $derived(inbox.filter((file) => !file.inboxReviewedAt).map((file) => file.url));
	/** @type {HTMLHeadingElement | undefined} */
	let inboxHeading = $state();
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
	/** @type {ReturnType<typeof MergePreviewDialog> | undefined} */
	let mergePreview = $state.raw();
	// The view the open merge preview started from. The dialog is modal, so the
	// view cannot change between preview and confirm.
	let mergeOrigin = '';
	// Shared by all queue loaders; a mutation reloads its own queue only
	// while it is still showing, so it can't discard the active queue's response.
	let requestId = 0;
	// The person last picked in each "Merge into" field ('' is the bulk field).
	/** @type {Record<string, string>} */
	let pickedTargets = {};
	// A picked person counts only while the field still shows their name;
	// otherwise accept typed text that names exactly one person.
	/** @param {string} field @param {string} [text] */
	function targetFor(field, text = '') {
		const picked = names.find((item) => item.id === pickedTargets[field]);
		return picked && personLabel(picked) === text.trim() ? picked.id : exactPerson(names, text)?.id;
	}
	/** @param {string} id @returns {Promise<PersonName[]>} */
	async function loadMergeSuggestions(id) {
		/** @type {{suggestions?: PersonName[]}} */
		const result = await requestJson(`/api/media/persons/${encodeURIComponent(id)}/merge-suggestions`);
		return result.suggestions || [];
	}

	/** @param {unknown} err */
	function apiError(err) {
		if (err instanceof ApiError && err.status === 401) { authRequired = true; return; }
		if (queue === 'inbox' && inboxScope === 'vaulted' && isVaultLocked(err)) { lockInbox(); return; }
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
		try { /** @type {{suggestions?: DuplicateMatch[], capped?: boolean}} */ const data = await requestJson('/api/media/duplicate-persons'); if (id === requestId) { matches = data.suggestions || []; matchesCapped = Boolean(data.capped); } }
		catch (err) { if (id === requestId) apiError(err); }
		finally { if (id === requestId) loading = false; }
	}
	async function loadMixed(reset = true) {
		const id = ++requestId, offset = reset ? 0 : mixedGroups.length;
		loading = true; error = '';
		if (reset) { mixedGroups = []; mixedTotal = 0; }
		try {
			/** @type {{groups: MixedGroupResult[], total: number}} */
			const data = await requestJson(`/api/media/mixed-groups?limit=${PAGE_SIZE}&offset=${offset}&qualityReview=${encodeURIComponent(statusFilter)}`);
			if (id !== requestId) return;
			const shown = new Set(mixedGroups.map(({ person }) => person.id));
			mixedGroups = [...mixedGroups, ...data.groups.filter(({ person }) => !shown.has(person.id))]; mixedTotal = data.total;
		} catch (err) { if (id === requestId) apiError(err); }
		finally { if (id === requestId) loading = false; }
	}
	// Never leave previously unlocked Vault cards or counts behind.
	function lockInbox() {
		inbox = []; inboxTotal = 0; inboxLocked = true;
		// The other queues keep their own request and messages.
		if (queue !== 'inbox') return;
		requestId++; loading = false; error = ''; message = '';
	}
	async function loadInbox(reset = true) {
		try { localStorage.setItem('inboxScope', inboxScope); localStorage.setItem('inboxFilter', inboxFilter); } catch { /* Storage is optional. */ }
		const id = ++requestId; loading = true; error = '';
		try {
			const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(reset ? 0 : inbox.length), inbox: inboxFilter, vault: inboxScope });
			// Favorites only decorate the cards; failing to load them must not empty the inbox.
			const [data, favoriteData] = await Promise.all([fetchMediaList(params), /** @type {Promise<{favorites?: string[]} | null>} */ (requestJson('/api/media/favorites').catch(() => null))]);
			if (id !== requestId) return;
			inboxLocked = false;
			inbox = reset ? data.files || [] : [...inbox, ...(data.files || [])]; inboxTotal = data.total ?? inbox.length; if (favoriteData) favorites = favoriteData.favorites || [];
		} catch (err) {
			if (id !== requestId) return;
			inbox = []; inboxTotal = 0;
			apiError(err);
		}
		finally { if (id === requestId) loading = false; }
	}
	async function refresh() {
		if (queue === 'recovery') { requestId++; loading = false; return; }
		if (queue === 'inbox') return loadInbox();
		if (queue === 'mixed') return loadMixed();
		await Promise.all([refreshNames(), queue === 'matches' ? loadMatches() : loadUnknown()]);
	}
	/** @param {string} next */
	function selectQueue(next) {
		queue = next; selected = []; error = ''; message = '';
		const url = new URL(window.location.href); url.searchParams.set('queue', next);
		// Record this URL as a full route so Back/Forward restores Review and
		// its queue when returning from a person page or the People grid.
		void goto(url, { replace: true, reset: false }); void refresh();
	}
	/** @param {{id: string, qualityReviewedAt?: number | null}} person */
	async function markPerson(person) {
		busy = true; error = '';
		const reviewed = !person.qualityReviewedAt;
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}/quality-review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewed }) });
			window.dispatchEvent(new Event('inbox-reviewed'));
			if (queue === 'unknown') await loadUnknown();
			else if (queue === 'mixed') showMark(person.id, reviewed);
		} catch (err) { apiError(err); } finally { busy = false; }
	}
	// Changes only the marked group, so the list keeps its place.
	/** @param {string} id @param {boolean} reviewed */
	function showMark(id, reviewed) {
		if (statusFilter === 'all') {
			mixedGroups = mixedGroups.map((group) => group.person.id === id ? { ...group, person: { ...group.person, qualityReviewedAt: reviewed ? Date.now() / 1000 : null } } : group);
			return;
		}
		const left = mixedGroups.filter(({ person }) => person.id !== id);
		mixedTotal -= mixedGroups.length - left.length;
		mixedGroups = left;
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
	// Identifies what Review shows: a person merge or delete reloads its own view
	// only while that view still shows, so it never resets a newer queue or
	// filter. Selecting a queue or filter reloads it anyway.
	const currentView = () => (queue === 'unknown' ? `unknown:${statusFilter}` : queue);
	/** @param {string} origin */
	async function refreshAfterMutation(origin) {
		await (origin === currentView() ? refresh() : refreshNames());
	}
	/** @param {string[]} sourceIds @param {string | undefined} targetId */
	function previewMerge(sourceIds, targetId) {
		if (!targetId || sourceIds.includes(targetId) || !sourceIds.length) { error = 'Choose a different existing person as the merge target.'; return; }
		mergeOrigin = currentView();
		void mergePreview?.open(sourceIds, targetId);
	}
	/** @param {{sourceIds: string[], completed: number, error: string}} outcome */
	async function mergeCompleted({ sourceIds, completed, error: failure }) {
		if (!failure) message = `Merged ${completed} people.`;
		await refreshAfterMutation(mergeOrigin);
		if (failure) error = `${completed} of ${sourceIds.length} completed. ${failure}`;
		window.dispatchEvent(new Event('inbox-reviewed'));
	}
	/** @param {string[]} ids */
	async function deletePeople(ids) {
		if (!ids.length || !window.confirm(`Delete ${ids.length} selected people? This cannot be undone.`)) return;
		busy = true; let completed = 0, failure = '';
		const origin = currentView();
		try { for (const id of ids) { await requestJson(`/api/media/persons/${encodeURIComponent(id)}`, { method: 'DELETE' }); completed++; } message = `Deleted ${completed} people.`; }
		catch (err) { failure = `${completed} of ${ids.length} completed. ${/** @type {Error} */ (err).message}`; }
		finally { busy = false; await refreshAfterMutation(origin); if (failure) error = failure; window.dispatchEvent(new Event('inbox-reviewed')); }
	}
	/** @param {DuplicateMatch} match */
	async function dismissMatch(match) {
		busy = true;
		try { await requestJson('/api/media/duplicate-persons/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personAId: match.personA.id, personBId: match.personB.id }) }); if (queue === 'matches') await loadMatches(); }
		catch (err) { apiError(err); } finally { busy = false; }
	}
	/** @param {number} count @param {string} scope */
	function inboxItemCount(count, scope) {
		return `${count} ${scope === 'vaulted' ? 'Vault' : 'Library'} item${count === 1 ? '' : 's'}`;
	}
	/** @param {string[]} urls @param {boolean} reviewed */
	async function reviewInbox(urls, reviewed, bulk = false) {
		if (!urls.length || busy || loading) return;
		if (bulk) inboxHeading?.focus();
		busy = true;
		message = ''; error = '';
		const scope = inboxScope, filter = inboxFilter;
		let completed = 0;
		try {
			for (let offset = 0; offset < urls.length; offset += 500) {
				/** @type {{updated: number}} */
				const result = await requestJson('/api/media/inbox/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls: urls.slice(offset, offset + 500), reviewed }) });
				completed += result.updated;
			}
		} catch (err) { apiError(err); }
		finally {
			if (completed) {
				window.dispatchEvent(new Event('inbox-reviewed'));
				if (queue === 'inbox' && scope === inboxScope && filter === inboxFilter) {
					const mutationError = error;
					await loadInbox();
					if (queue === 'inbox' && scope === inboxScope && filter === inboxFilter) {
						if (bulk && !inboxLocked) message = `Marked ${inboxItemCount(completed, scope)} reviewed.`;
						if (mutationError && !error) error = mutationError;
					}
				}
			}
			busy = false;
		}
	}
	function changeInboxView() {
		inbox = []; inboxTotal = 0; message = '';
		if (inboxScope !== 'vaulted') inboxLocked = false;
		void loadInbox();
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
		if (!window.confirm(`Delete "${url.split('/').pop()}"? ${deleteWarning([inbox.find((file) => file.url === url)])}`)) return false;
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
		if (requested && ['unknown', 'mixed', 'matches', 'inbox', 'recovery'].includes(requested)) queue = requested;
		const locked = () => { if (inboxScope === 'vaulted') lockInbox(); if (queue === 'mixed') void loadMixed(); };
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
		<header class="workspace-heading"><p>Review new media, unknown people, mixed groups, and possible matches.</p></header>
		<nav class="review-tabs" aria-label="Review queues">
			{#each [{id:'inbox',label:'New media'}, {id:'unknown',label:'Unknown people'}, {id:'mixed',label:'Mixed groups'}, {id:'matches',label:'Possible matches'}, {id:'recovery',label:'Profile recovery'}] as item (item.id)}<button type="button" aria-pressed={queue === item.id} onclick={() => selectQueue(item.id)}>{item.label}</button>{/each}
		</nav>
		{#if error}<p role="alert">{error}</p>{/if}{#if message}<p role="status">{message}</p>{/if}
		{#if queue === 'recovery'}
			<ProfileRecovery />
		{:else if queue === 'unknown'}
			<section class="review-header"><div class="review-header-text"><h2>Unknown people</h2><p>Name people, mark them reviewed, or merge them into someone you know.</p></div><div class="review-header-controls"><select aria-label="Unknown person review status" value={statusFilter} onchange={(event) => { statusFilter = event.currentTarget.value; void loadUnknown(); }}><option value="unreviewed">Unreviewed people</option><option value="reviewed">Reviewed people</option><option value="all">All unknown people</option></select><button type="button" class="secondary" disabled={busy} onclick={refresh}>Refresh</button></div></section>
			<div class="review-bulk-actions"><label><input type="checkbox" checked={people.length > 0 && selected.length === people.length} disabled={busy || !people.length} onchange={(event) => (selected = event.currentTarget.checked ? people.map((person) => person.id) : [])} /> Select displayed</label><span>{selected.length} selected</span><PersonPicker people={names} placeholder="Merge into person" label="Bulk merge target" bind:value={targetLabel} onpick={(target) => (pickedTargets[''] = target.id)} /><button disabled={busy || !selected.length} onclick={() => previewMerge(selected, targetFor('', targetLabel))}>Merge selected</button><button class="danger" disabled={busy || !selected.length} onclick={() => deletePeople(selected)}>Delete selected</button></div>
			{#if !loading && !people.length}
				<p class="empty-state">No people match this review filter.{statusFilter === 'all' ? '' : ' Try All unknown people to see the full queue.'}</p>
				{#if statusFilter !== 'all'}<div class="empty-state-actions"><button type="button" onclick={() => { statusFilter = 'all'; void loadUnknown(); }}>Show all unknown people</button></div>{/if}
			{:else if people.length}<p class="review-count" role="status">{total} {total === 1 ? 'person' : 'people'} to review</p>{/if}
			<section class="persons-grid" aria-label="Unknown people">{#each people as person (person.id)}<article class="person-card">
				<label class="review-select"><input type="checkbox" checked={selected.includes(person.id)} disabled={busy} onchange={(event) => (selected = event.currentTarget.checked ? [...selected, person.id] : selected.filter((id) => id !== person.id))} /> Select</label>
				<div class="review-photo"><a href={`/person/${encodeURIComponent(person.slug || person.id)}`} aria-label={`View ${person.name || person.id}`}>{#if person.faceUrl}<img src={person.faceUrl} alt="" loading="lazy" />{/if}</a><button class="review-favorite" type="button" aria-pressed={Boolean(person.favorite)} aria-label={person.favorite ? 'Remove from favorites' : 'Add to favorites'} onclick={() => togglePersonFavorite(person)}>{person.favorite ? '★' : '☆'}</button></div>
				<a class="review-person-name" href={`/person/${encodeURIComponent(person.slug || person.id)}`}>{person.name || person.id}</a>
				<p class="review-face-count">{person.count ?? 0} faces</p>
				<div class="review-field"><label for={`rename-${person.id}`}>Name</label><div class="review-input-row"><input id={`rename-${person.id}`} value={renameDrafts[person.id] || ''} oninput={(event) => (renameDrafts[person.id] = event.currentTarget.value)} onkeydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void renamePerson(person); } else if (event.key === 'Escape') renameDrafts[person.id] = ''; }} /><button class="secondary" disabled={busy} onclick={() => renamePerson(person)}>Rename</button></div></div>
				<div class="review-field"><label for={`merge-${person.id}`}>Merge into</label><div class="review-input-row"><PersonPicker id={`merge-${person.id}`} people={names} excludeId={person.id} loadSuggestions={() => loadMergeSuggestions(person.id)} label={`Merge ${person.name || person.id} into`} placeholder="" bind:value={mergeDrafts[person.id]} onpick={(target) => (pickedTargets[person.id] = target.id)} /><button class="secondary" disabled={busy} onclick={() => previewMerge([person.id], targetFor(person.id, mergeDrafts[person.id]))}>Preview</button></div></div>
				<div class="review-card-actions"><button disabled={busy} onclick={() => markPerson(person)}>{person.qualityReviewedAt ? 'Mark unreviewed' : 'Mark reviewed'}</button><button class="danger" disabled={busy} onclick={() => deletePeople([person.id])}>Delete</button></div>
			</article>{/each}</section>
			{#if people.length < total}<button class="load-more" disabled={loading || busy} onclick={() => loadUnknown(false)}>Load more unknown people</button>{/if}
		{:else if queue === 'mixed'}
			<section class="review-header"><div class="review-header-text"><h2>Mixed groups</h2><p>People whose faces do not all look alike, the most doubtful first. An account collects every face in its own posts, so friends and strangers end up there too. Nothing changes until you move or reject a face.</p></div><div class="review-header-controls"><select aria-label="Mixed group review status" value={statusFilter} onchange={(event) => { statusFilter = event.currentTarget.value; void loadMixed(); }}><option value="unreviewed">Unreviewed groups</option><option value="reviewed">Reviewed groups</option><option value="all">All mixed groups</option></select><button type="button" class="secondary" disabled={busy || loading} onclick={() => loadMixed()}>Refresh</button></div></section>
			{#if mixedGroups.length}<p class="review-count" role="status">{mixedTotal} mixed {mixedTotal === 1 ? 'group' : 'groups'}</p>
			{:else if loading}<p role="status">Comparing faces. The first time after a restart takes a few seconds.</p>
			{:else if !error}<p class="empty-state">No mixed groups match this review filter.</p>{/if}
			{#each mixedGroups as group (group.person.id)}<MixedGroup {group} {busy} onmark={() => markPerson(group.person)} />{/each}
			{#if mixedGroups.length < mixedTotal}<button class="load-more" disabled={loading || busy} onclick={() => loadMixed(false)}>Load more mixed groups</button>{/if}
		{:else if queue === 'matches'}
			<section class="review-header"><div><h2>Possible matches</h2><p>Compare people before merging them.</p></div><button disabled={busy} onclick={loadMatches}>Refresh</button></section>
			{#if !loading && !matches.length}<p class="empty-state">{matchesCapped ? 'There are too many people to compare them all here. Open a person and use Merge into to see who looks like them.' : 'No possible matches need review.'}</p>{/if}
			{#each matches as match (`${match.personA.id}:${match.personB.id}`)}<div class="duplicate-suggestion-row">{#if match.personA.faceUrl}<img src={match.personA.faceUrl} alt="" />{/if}{#if match.personB.faceUrl}<img src={match.personB.faceUrl} alt="" />{/if}<span>{match.personA.name} ↔ {match.personB.name}</span><span>{Math.round(match.confidence * 100)}% match · {match.personA.faceCount} vs {match.personB.faceCount} faces</span><button disabled={busy} onclick={() => previewMerge([match.personB.id], match.personA.id)}>Keep {match.personA.name}</button><button disabled={busy} onclick={() => previewMerge([match.personA.id], match.personB.id)}>Keep {match.personB.name}</button><button disabled={busy} onclick={() => dismissMatch(match)}>Keep separate</button><MatchEvidence personA={match.personA} personB={match.personB} /></div>{/each}
		{:else}
			<section class="toolbar"><h2 bind:this={inboxHeading} tabindex="-1">New media inbox</h2><select aria-label="Inbox media scope" value={inboxScope} onchange={(event) => { inboxScope = event.currentTarget.value; changeInboxView(); }}><option value="unvaulted">Library</option><option value="vaulted">Vault</option></select><select aria-label="Inbox review status" value={inboxFilter} onchange={(event) => { inboxFilter = event.currentTarget.value; changeInboxView(); }}><option value="unreviewed">Unreviewed</option><option value="reviewed">Reviewed</option><option value="all">All arrivals</option></select>{#if !inboxLocked}<button disabled={loading || busy} onclick={() => loadInbox()}>Refresh</button><button disabled={loading || busy || !eligibleUrls.length} onclick={() => reviewInbox(eligibleUrls, true, true)}>Mark {inboxItemCount(eligibleUrls.length, inboxScope)} reviewed</button>{/if}</section>
			{#if inboxLocked}
				<VaultUnlock purpose="see its new media" onunlock={() => { inboxLocked = false; return loadInbox(); }} />
			{:else}
			<p>Newest arrivals first. Opening media does not mark it reviewed.</p><p role="status">{inboxTotal ? `${inboxTotal} ${inboxFilter === 'unreviewed' ? 'unreviewed ' : ''}arrival${inboxTotal === 1 ? '' : 's'}` : loading || error ? '' : `No ${inboxFilter === 'unreviewed' ? 'unreviewed ' : ''}arrivals in this scope.`}</p>
			<section class="media-grid" aria-label="New media">{#each inbox as file (file.url)}<article class="media-card"><button class="media-thumb" onclick={() => openMedia(file)} aria-label={`Open ${file.url.split('/').pop()}`}>{#if file.type === 'video'}<video src={file.url} preload="metadata" muted playsinline></video>{:else}<img src={cardPicture(file.url)} alt="" loading="lazy" />{/if}</button><p>{file.provenance?.arrivalBasis === 'discovered' ? 'Discovered' : 'Arrived'} {new Date(/** @type {number} */ (file.provenance?.arrivedAt) * 1000).toLocaleDateString()}</p><button disabled={loading || busy} onclick={() => reviewInbox([file.url], !file.inboxReviewedAt)}>{file.inboxReviewedAt ? 'Mark unreviewed' : 'Mark reviewed'}</button></article>{/each}</section>
			{#if inbox.length < inboxTotal}<button class="load-more" disabled={loading || busy} onclick={() => loadInbox(false)}>Load more arrivals</button>{/if}
			{/if}
		{/if}
		{#if loading && (queue !== 'mixed' || mixedGroups.length)}<p role="status">Loading…</p>{/if}
		<MergePreviewDialog bind:this={mergePreview} onmerged={mergeCompleted} />
	{/if}
</main>
<style>
	.review-tabs { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0; }
	.review-tabs button { background:var(--card-bg); border-color:var(--border); color:var(--text); }
	.review-tabs button[aria-pressed='true'] { background:var(--accent); border-color:var(--accent); color:#fff; }
	.review-header { flex-wrap:wrap; align-items:center; }
	.review-header-text { flex:1 1 300px; }
	.review-header-controls { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
	.review-header-controls select, .toolbar select { max-width:100%; }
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
	.review-input-row :global(input) { width:0; flex:1 1 auto; }
	.review-input-row button { flex:0 0 auto; }
	.review-card-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top:auto; }
	.review-card-actions button { flex:1 1 auto; }
	.library-auth-panel form { display:grid; gap:10px; }
</style>
