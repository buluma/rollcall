<script>
	// @ts-nocheck
	import { beforeNavigate } from '$app/navigation';
	import { onMount, tick } from 'svelte';
	import {
		ApiError,
		clearStoredToken,
		getAuthStatus,
		getStoredToken,
		passwordLogin,
		passwordLogout,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';

	const PAGE_SIZE = 60;
	// Session-scoped browse context shared with the legacy page and the person
	// page, which reads personOrder for prev/next. Opening a person and coming
	// back returns to the same grid; a new browser session starts at defaults.
	const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';
	const SORT_VALUES = ['', 'count', 'latest'];
	const DATE_VALUES = ['', 'today', 'week', 'month', 'older'];

	let auth = $state({ loading: true, configured: false, authenticated: false, via: null });
	let authRequired = $state(false);
	let authMode = $state('password');
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);
	let apiOnline = $state(false);

	let filters = $state({ search: '', hideSingles: true, favoritesOnly: false, sort: 'count', date: '' });
	let filterPanelOpen = $state(false);
	let people = $state([]);
	let peopleTotal = $state(0);
	let peopleOffset = $state(0);
	let loading = $state(false);
	let loadingMore = $state(false);
	let pageError = $state('');
	let toastMessage = $state('');
	let editingPersonId = $state('');
	let renameDrafts = $state({});
	let mergeDrafts = $state({});
	let personNames = $state([]);
	let mergeDialog;
	let mergePlan = $state(null);
	let mergeSubmitting = $state(false);
	let listRequestId = 0;
	let searchTimer;
	let toastTimer;

	const mergeChoices = $derived.by(() => {
		const counts = new Map();
		for (const person of personNames) {
			const name = person.name || person.id;
			counts.set(name, (counts.get(name) || 0) + 1);
		}
		const used = new Set();
		return personNames.map((person) => {
			const name = person.name || person.id;
			let label = counts.get(name) > 1 ? `${name} (${person.id.slice(-6)})` : name;
			while (used.has(label)) label = `${label} (${person.id})`;
			used.add(label);
			return { id: person.id, label };
		});
	});

	function readBrowseContext() {
		try {
			const value = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
			return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	}

	function restoreBrowseState() {
		const saved = readBrowseContext();
		filters = {
			search: typeof saved.searchTerm === 'string' ? saved.searchTerm : filters.search,
			hideSingles: typeof saved.hideSingles === 'boolean' ? saved.hideSingles : filters.hideSingles,
			favoritesOnly: typeof saved.favoritesOnly === 'boolean' ? saved.favoritesOnly : filters.favoritesOnly,
			sort: SORT_VALUES.includes(saved.personsSort) ? saved.personsSort : filters.sort,
			date: DATE_VALUES.includes(saved.personsDateFilter) ? saved.personsDateFilter : filters.date
		};
		return saved;
	}

	function saveBrowseState() {
		try {
			sessionStorage.setItem(
				BROWSE_CONTEXT_KEY,
				JSON.stringify({
					...readBrowseContext(),
					activeTab: 'people',
					searchTerm: filters.search,
					hideSingles: filters.hideSingles,
					favoritesOnly: filters.favoritesOnly,
					personsSort: filters.sort,
					personsDateFilter: filters.date,
					scrollY: window.scrollY || 0,
					personOrder: people.map((person) => person.id)
				})
			);
		} catch {
			// Storage may be disabled. Navigation still works, just without restore.
		}
	}

	// Saved before navigating, while the grid and its scroll position are intact.
	beforeNavigate(saveBrowseState);

	onMount(() => {
		const saved = restoreBrowseState();
		initialize(saved.activeTab === 'people' ? saved : null);
		const mediaChanged = () => { void loadPeople(true); void loadPersonNames(); };
		window.addEventListener('rollcall-media-changed', mediaChanged);
		window.addEventListener('pagehide', saveBrowseState);
		return () => {
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			window.removeEventListener('pagehide', saveBrowseState);
			clearTimeout(searchTimer);
			clearTimeout(toastTimer);
		};
	});

	async function initialize(returning = null) {
		try {
			auth = { loading: false, ...(await getAuthStatus()) };
			apiOnline = true;
			authMode = auth.configured ? 'password' : 'token';
			if (auth.configured && !auth.authenticated) return;
			await loadPeople(true);
			if (returning) await restorePosition(returning);
			if (!authRequired) await loadPersonNames();
		} catch (error) {
			auth = { loading: false, configured: false, authenticated: false, via: null };
			apiOnline = false;
			pageError = error.message || 'Could not connect to the Rollcall API.';
		}
	}

	// Coming back to People: load as many pages as were showing, then scroll
	// back to where the grid was left.
	async function restorePosition(saved) {
		const target = Array.isArray(saved.personOrder) ? saved.personOrder.length : 0;
		while (people.length < target && peopleOffset < peopleTotal && !pageError && !authRequired) {
			const before = people.length;
			await loadPeople(false);
			if (people.length === before) break;
		}
		await tick();
		if (Number.isFinite(saved.scrollY) && saved.scrollY > 0) window.scrollTo(0, saved.scrollY);
	}

	function setAuthStatus(status) {
		auth = { loading: false, ...status };
		apiOnline = true;
		authRequired = false;
		authError = '';
	}

	function handleApiError(error) {
		pageError = error.message || 'Rollcall could not complete the request.';
		if (error instanceof ApiError && error.status === 401) {
			authRequired = true;
			pageError = '';
		}
	}

	// Card actions report failures as toasts; pageError replaces the grid and
	// is reserved for a failed list load.
	function handleActionError(error, prefix) {
		if (error instanceof ApiError && error.status === 401) authRequired = true;
		else notify(`${prefix}: ${error.message || 'Rollcall could not complete the request.'}`, true);
	}

	async function loadPeople(reset = true) {
		const requestId = ++listRequestId;
		const offset = reset ? 0 : peopleOffset;
		if (reset) loading = true;
		else loadingMore = true;
		pageError = '';
		const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
		const search = filters.search.trim();
		if (search) params.set('search', search);
		if (filters.hideSingles) params.set('minCount', '2');
		if (filters.favoritesOnly) params.set('favoritesOnly', 'true');
		if (filters.sort) params.set('sort', filters.sort);
		if (filters.date) {
			params.set('date', filters.date);
			if (filters.date === 'today') params.set('dateOffset', String(new Date().getTimezoneOffset()));
		}
		try {
			const data = await requestJson(`/api/media/persons?${params}`);
			if (requestId !== listRequestId) return;
			people = reset ? data.persons || [] : [...people, ...(data.persons || [])];
			peopleOffset = offset + (data.persons || []).length;
			peopleTotal = typeof data.total === 'number' ? data.total : people.length;
			apiOnline = true;
		} catch (error) {
			if (requestId === listRequestId) handleApiError(error);
		} finally {
			if (requestId === listRequestId) {
				loading = false;
				loadingMore = false;
			}
		}
	}

	async function loadPersonNames() {
		try {
			const data = await requestJson('/api/media/persons-names');
			personNames = data.persons || [];
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) authRequired = true;
		}
	}

	function updateFilter(key, value) {
		filters[key] = value;
		loadPeople(true);
	}

	function handleSearchInput(event) {
		filters.search = event.currentTarget.value;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => loadPeople(true), 300);
	}

	function clearFilters() {
		clearTimeout(searchTimer);
		filters = { search: '', hideSingles: false, favoritesOnly: false, sort: 'count', date: '' };
		loadPeople(true);
	}

	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}

	let toastIsError = $state(false);

	function beginRename(person) {
		editingPersonId = person.id;
		renameDrafts[person.id] = person.name || '';
	}

	function cancelRename() {
		editingPersonId = '';
	}

	async function saveRename(person) {
		const name = (renameDrafts[person.id] || '').trim();
		if (!name) {
			notify('Enter a name before saving.', true);
			return;
		}
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name })
			});
			people = people.map((item) => (item.id === person.id ? { ...item, name } : item));
			editingPersonId = '';
			await loadPersonNames();
			notify('Person renamed.');
		} catch (error) {
			handleActionError(error, 'Rename failed');
		}
	}

	async function toggleFavorite(person) {
		try {
			const result = await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ favorite: true })
			});
			if (filters.favoritesOnly && !result.favorite) await loadPeople(true);
			else people = people.map((item) => (item.id === person.id ? { ...item, favorite: result.favorite } : item));
		} catch (error) {
			handleActionError(error, 'Could not update favorite');
		}
	}

	async function deletePerson(person) {
		const label = person.name || person.id;
		if (!confirm(`Delete "${label}"? This cannot be undone.`)) return;
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, { method: 'DELETE' });
			await loadPeople(true);
			await loadPersonNames();
			notify('Person deleted.');
		} catch (error) {
			handleActionError(error, 'Delete failed');
		}
	}

	async function startMerge(source) {
		const selection = mergeChoices.find((item) => item.label === mergeDrafts[source.id]);
		if (!selection || selection.id === source.id) {
			notify('Choose another person from the suggestions.', true);
			return;
		}
		const target = personNames.find((item) => item.id === selection.id);
		mergePlan = { source, target, sourceDetails: null, targetDetails: null, loading: true, error: '' };
		await tick();
		mergeDialog?.showModal();
		try {
			const [sourceDetails, targetDetails] = await Promise.all([
				requestJson(`/api/media/persons/${encodeURIComponent(source.id)}?limit=1`),
				requestJson(`/api/media/persons/${encodeURIComponent(selection.id)}?limit=1`)
			]);
			mergePlan = { ...mergePlan, sourceDetails, targetDetails, loading: false };
		} catch (error) {
			mergePlan = { ...mergePlan, loading: false, error: error.message || 'Could not load the merge preview.' };
		}
	}

	function closeMerge() {
		mergeDialog?.close();
		mergePlan = null;
		mergeSubmitting = false;
	}

	async function confirmMerge() {
		if (!mergePlan || !mergePlan.sourceDetails || !mergePlan.targetDetails) return;
		mergeSubmitting = true;
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(mergePlan.source.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mergeInto: mergePlan.target.id })
			});
			closeMerge();
			await loadPeople(true);
			await loadPersonNames();
			notify('People merged. Media files were not deleted.');
		} catch (error) {
			mergePlan = { ...mergePlan, error: error.message || 'Could not merge people.' };
			mergeSubmitting = false;
		}
	}

	async function submitAuth(event) {
		event.preventDefault();
		authSubmitting = true;
		authError = '';
		try {
			if (auth.configured) {
				await passwordLogin(authPassword);
			} else {
				if (!authToken.trim()) throw new Error('Enter the API token.');
				setStoredToken(authToken.trim());
			}
			const status = await getAuthStatus();
			if (!status.authenticated) throw new Error('Sign-in was not accepted.');
			setAuthStatus(status);
			authPassword = '';
			authToken = '';
			await loadPeople(true);
			if (!authRequired) await loadPersonNames();
		} catch (error) {
			authError = error.message || 'Sign-in failed.';
			if (!auth.configured) clearStoredToken();
		} finally {
			authSubmitting = false;
		}
	}

	async function signOut() {
		try {
			if (auth.via === 'token') clearStoredToken();
			else await passwordLogout();
			auth = { loading: false, ...(await getAuthStatus()) };
			people = [];
			personNames = [];
			if (!auth.configured) await loadPeople(true);
		} catch (error) {
			notify(error.message || 'Could not sign out.', true);
		}
	}

	function personDetailHref(id) {
		return `/person/${encodeURIComponent(id)}`;
	}

	function personName(person) {
		return person.name || person.id;
	}

	function dateFilterActive() {
		return filters.search.trim() || filters.hideSingles || filters.favoritesOnly || filters.date;
	}
</script>

<svelte:head>
	<title>People · Rollcall</title>
	<meta name="description" content="Browse the people found in your Rollcall media library." />
</svelte:head>

<div class="people-shell">
	<header class="people-header">
		<a class="brand" href="/" aria-label="Rollcall home">rollcall<span>.</span></a>
		<div class="people-header-actions">
			<span class="api-status" class:online={apiOnline} role="status" aria-live="polite">
				<span class="api-status-dot" aria-hidden="true"></span>
				{apiOnline ? 'Connected' : 'Connecting'}
			</span>
			{#if auth.authenticated}
				<button type="button" class="secondary-action" onclick={signOut}>
					{auth.via === 'token' ? 'Forget token' : 'Sign out'}
				</button>
			{/if}
		</div>
	</header>

	<main>
		{#if auth.loading}
			<p class="empty-state" role="status">Connecting to Rollcall…</p>
		{:else if authRequired || (auth.configured && !auth.authenticated)}
			<section class="workspace-heading">
				<h1>Sign in to Rollcall</h1>
				<p>Authenticate to browse your private people index.</p>
			</section>
			<form class="auth-panel" onsubmit={submitAuth}>
				{#if auth.configured}
					<label for="people-password">App password</label>
					<input id="people-password" type="password" autocomplete="current-password" bind:value={authPassword} required />
				{:else}
					<label for="people-token">API token</label>
					<input id="people-token" type="password" autocomplete="current-password" bind:value={authToken} required />
				{/if}
				{#if authError}<p class="auth-error" role="alert">{authError}</p>{/if}
				<button class="primary-action" type="submit" disabled={authSubmitting}>
					{authSubmitting ? 'Signing in…' : 'Sign in'}
				</button>
			</form>
		{:else}
			<header class="workspace-heading">
				<h1>People</h1>
				<p>Find familiar faces and explore their photos and videos.</p>
			</header>

			<section class="toolbar people-toolbar" aria-label="People filters">
				<input
					id="search"
					type="search"
					placeholder="Search people…"
					aria-label="Search people"
					value={filters.search}
					oninput={handleSearchInput}
				/>
				<details class="control-panel people-filters" bind:open={filterPanelOpen}>
					<summary aria-controls="people-filter-panel">Filters and sorting</summary>
				</details>
				<div id="people-filter-panel" class="control-panel-content" hidden={!filterPanelOpen}>
					<label class="checkbox-label">
						<input type="checkbox" checked={filters.hideSingles} onchange={(event) => updateFilter('hideSingles', event.currentTarget.checked)} />
						Hide people with only one match
					</label>
					<label class="checkbox-label">
						<input type="checkbox" checked={filters.favoritesOnly} onchange={(event) => updateFilter('favoritesOnly', event.currentTarget.checked)} />
						Favorites only
					</label>
					<select aria-label="Sort people by" value={filters.sort} onchange={(event) => updateFilter('sort', event.currentTarget.value)}>
						<option value="count">Sort: most faces</option>
						<option value="latest">Sort: latest media</option>
						<option value="">Sort: default</option>
					</select>
					<select aria-label="Filter people by date" value={filters.date} onchange={(event) => updateFilter('date', event.currentTarget.value)}>
						<option value="">Any date</option>
						<option value="today">Today</option>
						<option value="week">Last 7 days</option>
						<option value="month">Last 30 days</option>
						<option value="older">Older</option>
					</select>
				</div>
			</section>

			{#if pageError}
				<p class="empty-state error-state" role="alert">Could not load people: {pageError}</p>
			{:else if loading && people.length === 0}
				<p class="empty-state" role="status">Loading people…</p>
			{:else if people.length === 0}
				<p class="empty-state" role="status">
					{dateFilterActive() ? 'No people match the current filters.' : 'No people yet. Add media to your Library to get started.'}
				</p>
				{#if filters.search.trim() || filters.hideSingles || filters.favoritesOnly || filters.date}
					<div class="empty-state-actions">
						<button type="button" onclick={clearFilters}>Clear filters</button>
					</div>
				{/if}
			{:else}
				<p class="people-count" aria-live="polite">Showing {people.length} of {peopleTotal} {peopleTotal === 1 ? 'person' : 'people'}</p>
				<section class="persons-grid" aria-label="People" aria-busy={loading || loadingMore}>
					{#each people as person (person.id)}
						<article class="person-card">
							<a class="person-card-image-link" href={personDetailHref(person.id)} aria-label={`View all media for ${personName(person)}`}>
								<img src={person.faceUrl || '/favicon.svg'} alt={personName(person)} loading="lazy" />
							</a>
							<button
								type="button"
								class="person-fav-btn"
								aria-label={person.favorite ? `Remove ${personName(person)} from favorites` : `Favorite ${personName(person)}`}
								aria-pressed={Boolean(person.favorite)}
								title={person.favorite ? 'Remove from favorites' : 'Add to favorites'}
								onclick={() => toggleFavorite(person)}
							>{person.favorite ? '★' : '☆'}</button>
							{#if editingPersonId === person.id}
								<div class="name-row">
									<input
										type="text"
										aria-label={`Name for ${personName(person)}`}
										placeholder={person.id}
										bind:value={renameDrafts[person.id]}
										onkeydown={(event) => event.key === 'Enter' && saveRename(person)}
									/>
									<button type="button" onclick={() => saveRename(person)}>Save</button>
									<button type="button" class="secondary-action" onclick={cancelRename}>Cancel</button>
								</div>
							{:else}
								<div class="name-row">
									<span class="person-card-name">{personName(person)}</span>
									<button type="button" class="rename-btn" title={`Rename ${personName(person)}`} aria-label={`Rename ${personName(person)}`} onclick={() => beginRename(person)}>✎</button>
								</div>
							{/if}
							<div class="person-card-footer">
								<div class="person-meta">
									<span>{person.count} face{person.count === 1 ? '' : 's'}</span>
									<span title="How closely this person's detected faces resemble each other, not how sure we are this is the right person.">
										similarity {typeof person.confidence === 'number' && person.count > 1 ? `${Math.round(person.confidence * 100)}%` : '—'}
									</span>
								</div>
								<details class="person-actions-menu">
									<summary aria-label={`More actions for ${personName(person)}`} title="More actions">⋯</summary>
									<div class="control-panel-content">
										<label>
											Merge into
											<input type="text" list="person-merge-options" placeholder="Choose a person" bind:value={mergeDrafts[person.id]} />
										</label>
										<button type="button" onclick={() => startMerge(person)}>Preview merge</button>
										<button type="button" class="danger" onclick={() => deletePerson(person)}>Delete person</button>
									</div>
								</details>
							</div>
						</article>
					{/each}
				</section>
				{#if peopleOffset < peopleTotal}
					<button class="load-more" type="button" disabled={loadingMore} onclick={() => loadPeople(false)}>
						{loadingMore ? 'Loading…' : 'Load more people'}
					</button>
				{/if}
			{/if}
		{/if}
	</main>

	{#if toastMessage}
		<div class="people-toast" class:error={toastIsError} role="status" aria-live="polite">{toastMessage}</div>
	{/if}

	<datalist id="person-merge-options">
		{#each mergeChoices as choice (choice.id)}<option value={choice.label}></option>{/each}
	</datalist>

	<dialog class="merge-preview" bind:this={mergeDialog} onclose={() => (mergePlan = null)}>
		<h2>Preview person merge</h2>
		{#if mergePlan?.loading}
			<p role="status">Loading faces and merge impact…</p>
		{:else if mergePlan?.error}
			<p class="auth-error" role="alert">{mergePlan.error}</p>
		{:else if mergePlan?.sourceDetails && mergePlan?.targetDetails}
			<div class="merge-preview-people">
				{#each [{ label: 'Keep', person: mergePlan.targetDetails }, { label: 'Merge into target', person: mergePlan.sourceDetails }] as item, index (`${index}-${item.person.id}`)}
					<section>
						<h3>{item.label}: {item.person.name || item.person.id}</h3>
						<p>{item.person.faces?.length || 0} faces · {item.person.total || 0} media items</p>
						<div class="merge-preview-faces">
							{#each (item.person.faces || []).slice(0, 12) as face (face.id || face.cropUrl)}
								{#if face.cropUrl}<img src={face.cropUrl} alt={`Face from ${item.person.name || item.person.id}`} loading="lazy" />{/if}
							{/each}
							{#if !item.person.faces?.length && item.person.faceUrl}<img src={item.person.faceUrl} alt={item.person.name || item.person.id} loading="lazy" />{/if}
						</div>
					</section>
				{/each}
			</div>
			<p>
				{mergePlan.sourceDetails.faces?.length || 0} source faces will be added to {mergePlan.targetDetails.name || mergePlan.targetDetails.id}.
				Media links and favorites are combined; no media files are deleted. This cannot be undone.
			</p>
		{/if}
		<div class="merge-preview-actions">
			<button type="button" class="secondary-action" onclick={closeMerge} disabled={mergeSubmitting}>Cancel</button>
			<button type="button" onclick={confirmMerge} disabled={mergeSubmitting || mergePlan?.loading || !mergePlan?.sourceDetails || Boolean(mergePlan?.error)}>
				{mergeSubmitting ? 'Merging…' : 'Confirm merge'}
			</button>
		</div>
	</dialog>
</div>

<style>
	.people-shell {
		min-height: 100vh;
	}

	.people-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 20px;
		padding: 14px 24px;
	}

	.brand {
		color: var(--text);
		font-size: 20px;
		font-weight: 700;
		letter-spacing: -0.06em;
		text-decoration: none;
	}

	.brand span {
		color: var(--accent);
	}

	.people-header-actions,
	.api-status {
		display: flex;
		align-items: center;
		gap: 10px;
	}

	.api-status {
		color: var(--muted);
		font-size: 11px;
	}

	.api-status-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: #a1a1aa;
	}

	.api-status.online .api-status-dot {
		background: #16a34a;
	}

	.auth-panel {
		width: min(100%, 420px);
		margin: 48px auto;
		padding: 24px;
		border: 1px solid var(--border);
		border-radius: 12px;
		background: var(--card-bg);
		display: grid;
		gap: 12px;
	}

	.auth-panel input {
		width: 100%;
		padding: 10px 12px;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: var(--bg);
		color: var(--text);
	}

	.auth-error,
	.error-state {
		color: var(--danger);
	}

	.people-count {
		margin: 0 0 12px;
		color: var(--muted);
		font-size: 11px;
	}

	.person-card-image-link {
		display: block;
		line-height: 0;
	}

	.person-card-image-link img {
		display: block;
	}

	.people-toast {
		position: fixed;
		z-index: 80;
		left: 50%;
		bottom: max(24px, env(safe-area-inset-bottom));
		transform: translateX(-50%);
		max-width: min(560px, calc(100vw - 32px));
		padding: 12px 16px;
		border-radius: 8px;
		background: #202024;
		color: #fff;
		box-shadow: 0 4px 18px #0004;
		font-size: 12px;
	}

	.people-toast.error {
		background: #991b1b;
	}

	@media (max-width: 560px) {
		.people-header {
			padding: 12px 16px;
		}
	}
</style>
