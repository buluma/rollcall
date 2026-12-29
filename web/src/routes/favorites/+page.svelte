<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import { onMount, tick } from 'svelte';
	import MediaCard from '#lib/MediaCard.svelte';
	import { deleteWarning } from '#lib/delete-warning.js';
	import ActiveFilters from '#lib/ActiveFilters.svelte';
	import { hasSize, sortBySize } from '#lib/file-size.js';
	import { savedSizes } from '#lib/search-filters.js';
	import SizeFilter from '#lib/SizeFilter.svelte';
	import { activePills, FAVORITES_PILLS, resetPill } from '#lib/filter-pills.js';
	import { sourceLabel } from '#lib/library-summary.js';
	import { filterParamsPresent, filtersFromParams, filtersToParams, FAVORITES_URL_FILTERS, urlWithFilters } from '#lib/url-filters.js';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import {
		ApiError,
		getAuthStatus,
		getStoredToken,
		isOwnMediaChange,
		notifyMediaChanged,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';

	const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';
	// Tags this page's media-changed announcements; it updates its own list.
	const MEDIA_CHANGE_SOURCE = Symbol('favorites');
	const DATE_OPTIONS = [
		{ value: '', label: 'Any date' },
		{ value: 'today', label: 'Today' },
		{ value: 'week', label: 'Last 7 days' },
		{ value: 'month', label: 'Last 30 days' },
		{ value: 'older', label: 'Older' }
	];
	const TYPE_OPTIONS = [
		{ value: '', label: 'All' },
		{ value: 'image', label: 'Photos' },
		{ value: 'video', label: 'Videos' }
	];

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} MediaFile */
	/** @typedef {{loading: boolean, configured: boolean, authenticated: boolean, required?: boolean, via: 'token' | 'session' | null}} AuthState */
	/** @typedef {{sort: string, person: string | null, source: string | null, date: string, type: string | null, minMb: number | null, maxMb: number | null}} FavoriteFilters */
	/**
	 * Saved browse context, shared with other pages; each field is validated before use.
	 * @typedef {{favSort?: string, favPersonFilter?: unknown, favSourceFilter?: unknown, favDateFilter?: string, favTypeFilter?: string, favMinMb?: unknown, favMaxMb?: unknown, scrollY?: number} & Record<string, unknown>} BrowseState
	 */
	/** @param {unknown} error */
	const errorText = (error) => /** @type {Error | null | undefined} */ (error)?.message;

	let auth = $state(/** @type {AuthState} */ ({ loading: true, configured: false, authenticated: false, via: null }));
	let authRequired = $state(false);
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);
	let pageError = $state('');
	let toastMessage = $state('');
	let toastIsError = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let toastTimer;
	let loading = $state(false);
	let favoriteRequestId = 0;
	let allFavoriteFiles = $state(/** @type {MediaFile[]} */ ([]));
	let favoriteUrls = $state(/** @type {string[]} */ ([]));
	let filters = $state(/** @type {FavoriteFilters} */ ({ sort: 'date-desc', person: null, source: null, date: '', type: null, minMb: null, maxMb: null }));

	let favoriteFiles = $derived(allFavoriteFiles.filter((file) => favoriteUrls.includes(file.url)));
	let personOptions = $derived(
		[...new Set(favoriteFiles.map(favoritePersonLabel))].sort((a, b) => a.localeCompare(b))
	);
	let sourceOptions = $derived(
		[...new Set(favoriteFiles.map(favoriteSourceLabel))].sort((a, b) => a.localeCompare(b))
	);
	const sortsBySize = $derived(filters.sort.startsWith('size-'));
	const showsSize = $derived(sortsBySize || filters.minMb !== null || filters.maxMb !== null);
	let visibleFiles = $derived.by(() => {
		let files = favoriteFiles;
		if (filters.type) files = files.filter((file) => file.type === filters.type);
		if (filters.person) files = files.filter((file) => favoritePersonLabel(file) === filters.person);
		if (filters.source) files = files.filter((file) => favoriteSourceLabel(file) === filters.source);
		if (filters.date) files = files.filter(matchesDateFilter);
		files = files.filter((file) => hasSize(file, filters));
		if (sortsBySize) return sortBySize(files, filters.sort, (file) => file.url);
		if (filters.sort === 'date-asc') files.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
		else if (filters.sort === 'person') files.sort((a, b) => favoritePersonLabel(a).localeCompare(favoritePersonLabel(b)));
		else files.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
		return files;
	});
	let summary = $derived(
		`${visibleFiles.length} of ${favoriteFiles.length} favorite${favoriteFiles.length === 1 ? '' : 's'}`
	);

	/** @param {MediaFile} file */
	function favoritePersonLabel(file) {
		return file.author?.handle || file.author?.name || 'Unknown';
	}

	/** @param {MediaFile} file */
	function favoriteSourceLabel(file) {
		return sourceLabel(file.sourceUrl);
	}

	/** @param {MediaFile} file */
	function matchesDateFilter(file) {
		const timestamp = Number(file.createdAt || 0) * 1000;
		const age = Date.now() - timestamp;
		const day = 24 * 60 * 60 * 1000;
		if (filters.date === 'today') {
			const start = new Date();
			start.setHours(0, 0, 0, 0);
			return timestamp >= start.getTime();
		}
		if (filters.date === 'week') return age >= 0 && age <= 7 * day;
		if (filters.date === 'month') return age >= 0 && age <= 30 * day;
		return age > 30 * day;
	}

	/** @returns {BrowseState} */
	function readBrowseState() {
		try {
			const value = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
			return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	}

	/** @param {BrowseState} [saved] */
	function restoreBrowseState(saved = readBrowseState()) {
		filters = {
			sort: ['date-desc', 'date-asc', 'person', 'size-desc', 'size-asc'].includes(/** @type {string} */ (saved.favSort)) ? /** @type {string} */ (saved.favSort) : 'date-desc',
			person: typeof saved.favPersonFilter === 'string' ? saved.favPersonFilter : null,
			source: typeof saved.favSourceFilter === 'string' ? saved.favSourceFilter : null,
			date: DATE_OPTIONS.some((item) => item.value === saved.favDateFilter) ? /** @type {string} */ (saved.favDateFilter) : '',
			type: ['image', 'video'].includes(/** @type {string} */ (saved.favTypeFilter)) ? /** @type {string} */ (saved.favTypeFilter) : null,
			...savedSizes({ minMb: saved.favMinMb, maxMb: saved.favMaxMb })
		};
	}

	function saveBrowseState() {
		try {
			sessionStorage.setItem(
				BROWSE_CONTEXT_KEY,
				JSON.stringify({
					...readBrowseState(),
					activeTab: 'favorites',
					favSort: filters.sort,
					favPersonFilter: filters.person,
					favSourceFilter: filters.source,
					favDateFilter: filters.date,
					favTypeFilter: filters.type,
					favMinMb: filters.minMb,
					favMaxMb: filters.maxMb,
					scrollY: window.scrollY || 0
				})
			);
		} catch {
			// Browsing still works if session storage is unavailable.
		}
	}

	// The filters are mirrored into the URL (RC-84) so a filtered Favorites
	// view can be bookmarked, shared and restored with back/forward.
	/** @param {Record<string, unknown>} value */
	const urlFilterKey = (value) => filtersToParams(value, FAVORITES_URL_FILTERS).toString();
	// Not until the first load, which drops a person or source with no favorites.
	let urlSyncReady = $state(false);

	// A URL with filter params is the whole filtered view: filters it doesn't
	// name go back to their defaults.
	/** @param {URL} url */
	function applyUrlFilters(url) {
		filters = /** @type {FavoriteFilters} */ (filtersFromParams(url.searchParams, FAVORITES_URL_FILTERS));
		saveBrowseState();
	}

	// Replaces the history entry with the current filters.
	function syncUrl() {
		// Already heading to another page: replacing the entry would cancel that.
		if (navigating.to && navigating.to.url.pathname !== window.location.pathname) return;
		const next = urlWithFilters(new URL(window.location.href), filters, FAVORITES_URL_FILTERS);
		if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
		void goto(next, { replace: true, reset: false });
	}

	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let urlSyncTimer;
	$effect(() => {
		if (!urlSyncReady) return;
		// Read here so the effect reruns when a filter changes.
		urlFilterKey(filters);
		clearTimeout(urlSyncTimer);
		urlSyncTimer = setTimeout(syncUrl, 0);
	});

	beforeNavigate(({ to }) => {
		if (!to || to.url.pathname !== window.location.pathname) clearTimeout(urlSyncTimer);
	});

	// Links and back/forward to Favorites keep this page mounted.
	afterNavigate(({ from, to, type }) => {
		if (!from || !to || from.url.pathname !== to.url.pathname) return;
		const params = to.url.searchParams;
		// Our own URL sync, or a link to what is already showing.
		if (urlFilterKey(filtersFromParams(params, FAVORITES_URL_FILTERS)) === urlFilterKey(filters)) return;
		// A plain /favorites link (the sidebar) keeps the current filters;
		// back/forward restores the whole view the entry showed.
		if (type !== 'popstate' && !filterParamsPresent(params, FAVORITES_URL_FILTERS)) return;
		applyUrlFilters(to.url);
	});

	/** @param {import('#lib/search-filters.js').SizeRange} range */
	function changeSize(range) {
		filters = { ...filters, ...range };
		saveBrowseState();
	}

	/** @param {Exclude<keyof FavoriteFilters, 'minMb' | 'maxMb'>} key @param {string} value */
	function changeFilter(key, value) {
		// sort and date are reset to the raw value on the next line.
		/** @type {Record<string, string | null>} */ (filters)[key] = value || null;
		if (key === 'sort' || key === 'date') filters[key] = value;
		saveBrowseState();
	}

	function clearFilters() {
		filters = { ...filters, person: null, source: null, date: '', type: null, minMb: null, maxMb: null };
		saveBrowseState();
	}

	const activeFilters = $derived(activePills(filters, FAVORITES_PILLS));

	/** @param {string} key */
	function removeFilter(key) {
		filters = resetPill(filters, key, FAVORITES_PILLS);
		saveBrowseState();
	}

	/** @param {unknown} error */
	function handleApiError(error) {
		if (error instanceof ApiError && error.status === 401) {
			authRequired = true;
			pageError = '';
			return;
		}
		pageError = errorText(error) || 'Rollcall could not complete the request.';
	}

	/** @param {string} message */
	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}


	/** @param {string} tag */
	async function openLibraryTag(tag) {
		const saved = readBrowseState();
		try {
			sessionStorage.setItem(
				BROWSE_CONTEXT_KEY,
				JSON.stringify({
					...saved,
					activeTab: 'photos',
					photoSearchTerm: '',
					mediaTagFilter: tag,
					scrollY: 0
				})
			);
		} catch {
			// The Library route can still apply the tag from the URL.
		}
		await goto(`/library?tag=${encodeURIComponent(tag)}`);
	}

	async function loadFavoriteMedia() {
		const requestId = ++favoriteRequestId;
		loading = true;
		pageError = '';
		try {
			/** @type {{media?: MediaFile[]}} */
			const result = await requestJson('/api/media/favorites/media');
			if (requestId !== favoriteRequestId) return;
			allFavoriteFiles = result.media || [];
			favoriteUrls = allFavoriteFiles.map((file) => file.url);
			if (filters.person && !allFavoriteFiles.some((file) => favoritePersonLabel(file) === filters.person)) {
				filters.person = null;
			}
			if (filters.source && !allFavoriteFiles.some((file) => favoriteSourceLabel(file) === filters.source)) {
				filters.source = null;
			}
		} catch (error) {
			if (requestId === favoriteRequestId) handleApiError(error);
		} finally {
			if (requestId === favoriteRequestId) loading = false;
		}
	}

	async function initialize() {
		const token = getStoredToken();
		if (token) setStoredToken(token);
		try {
			auth = { loading: false, ...(await getAuthStatus()) };
			authRequired = Boolean(auth.configured && !auth.authenticated);
			if (!authRequired) await loadFavoriteMedia();
		} catch (error) {
			auth = { loading: false, configured: false, authenticated: false, via: null };
			authRequired = true;
			authError = errorText(error) || 'Could not connect to Rollcall.';
		}
	}

	/** @param {SubmitEvent} event */
	async function submitLogin(event) {
		event.preventDefault();
		authSubmitting = true;
		authError = '';
		try {
			if (auth.configured) await passwordLogin(authPassword);
			else setStoredToken(authToken.trim());
			auth = { loading: false, ...(await getAuthStatus()) };
			authRequired = Boolean(auth.configured && !auth.authenticated);
			if (authRequired) {
				authError = 'Sign-in was not accepted.';
				return;
			}
			authPassword = '';
			authToken = '';
			await loadFavoriteMedia();
		} catch (error) {
			authError = errorText(error) || 'Sign-in failed.';
		} finally {
			authSubmitting = false;
		}
	}

	/** @param {string} url */
	async function toggleFavorite(url) {
		try {
			/** @type {{favorited: boolean}} */
			const result = await requestJson('/api/media/favorites', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			});
			favoriteUrls = result.favorited
				? [...new Set([...favoriteUrls, url])]
				: favoriteUrls.filter((item) => item !== url);
			const remaining = allFavoriteFiles.filter((file) => favoriteUrls.includes(file.url));
			if (filters.person && !remaining.some((file) => favoritePersonLabel(file) === filters.person)) {
				filters.person = null;
			}
			if (filters.source && !remaining.some((file) => favoriteSourceLabel(file) === filters.source)) {
				filters.source = null;
			}
			saveBrowseState();
			return true;
		} catch (error) {
			handleApiError(error);
			notify(`Favorite toggle failed: ${/** @type {Error} */ (error).message}`, true);
			return false;
		}
	}

	/** @param {string} url */
	async function deleteMediaFile(url) {
		let name = url.split('/').pop() || url;
		try {
			name = decodeURIComponent(name);
		} catch {
			// Keep the raw filename if it contains malformed escaping.
		}
		if (!window.confirm(`Delete "${name}"? ${deleteWarning([allFavoriteFiles.find((file) => file.url === url)])}`)) return false;
		try {
			await requestJson('/api/media/media', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			});
			allFavoriteFiles = allFavoriteFiles.filter((file) => file.url !== url);
			favoriteUrls = favoriteUrls.filter((item) => item !== url);
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			notify('Media deleted.');
			return true;
		} catch (error) {
			handleApiError(error);
			notify(`Delete failed: ${/** @type {Error} */ (error).message}`, true);
			return false;
		}
	}

	/** @param {MediaFile} file */
	function openMedia(file) {
		const index = visibleFiles.findIndex((item) => item.url === file.url);
		openViewer(visibleFiles, Math.max(0, index), {
			favorite: {
				isFavorite: (url) => favoriteUrls.includes(url),
				onToggleFavorite: toggleFavorite
			},
			delete: { onDelete: deleteMediaFile }
		});
	}

	onMount(() => {
		const savedBrowseState = readBrowseState();
		restoreBrowseState(savedBrowseState);
		const sessionFilters = urlFilterKey(filters);
		const url = new URL(window.location.href);
		// URL filters (RC-84) win over the session's; with none, the session's
		// filters stay and are written into the URL after the first load.
		if (filterParamsPresent(url.searchParams, FAVORITES_URL_FILTERS)) applyUrlFilters(url);
		// The scroll position only belongs to the view that was left.
		const sameView = urlFilterKey(filters) === sessionFilters;
		let mounted = true;
		const mediaChanged = (/** @type {Event} */ event) => {
			if (!isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) void loadFavoriteMedia();
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		void (async () => {
			await initialize();
			if (mounted) urlSyncReady = true;
			await tick();
			if (mounted && sameView && Number.isFinite(savedBrowseState.scrollY)) {
				window.scrollTo(0, /** @type {number} */ (savedBrowseState.scrollY));
			}
		})();
		return () => {
			mounted = false;
			favoriteRequestId++;
			clearTimeout(toastTimer);
			clearTimeout(urlSyncTimer);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			saveBrowseState();
		};
	});
</script>

<svelte:head>
	<title>Favorites · Rollcall</title>
	<meta name="description" content="Browse your saved photos and videos in Rollcall." />
</svelte:head>

<main>
	{#if auth.loading}
		<p class="empty-state" role="status">Connecting to Rollcall…</p>
	{:else if authRequired}
		<section class="auth-panel library-auth-panel" aria-labelledby="favorites-auth-title">
			<h1 id="favorites-auth-title">Sign in to view Favorites</h1>
			<p>Use your Rollcall credentials to view your saved photos and videos.</p>
			<form onsubmit={submitLogin}>
				{#if auth.configured}
					<label for="favorites-auth-password">App password</label>
					<input id="favorites-auth-password" type="password" autocomplete="current-password" bind:value={authPassword} required />
				{:else}
					<label for="favorites-auth-token">API token</label>
					<input id="favorites-auth-token" type="password" autocomplete="current-password" bind:value={authToken} required />
				{/if}
				{#if authError}<p class="auth-error" role="alert">{authError}</p>{/if}
				<button class="primary-action" type="submit" disabled={authSubmitting}>{authSubmitting ? 'Signing in…' : 'Sign in'}</button>
			</form>
		</section>
	{:else}
		<header class="workspace-heading">
			<p>Your saved photos and videos, together in one place.</p>
		</header>

		<details class="control-panel favorites-filters">
			<summary>Filters and sorting</summary>
			<div class="control-panel-content favorites-toolbar">
				<label class="sr-only" for="fav-sort">Sort favorites</label>
				<select id="fav-sort" aria-label="Sort favorites by" value={filters.sort} onchange={(event) => changeFilter('sort', event.currentTarget.value)}>
					<option value="date-desc">Sort: newest first</option>
					<option value="date-asc">Sort: oldest first</option>
					<option value="person">Sort: person A-Z</option>
					<option value="size-desc">Sort: largest first</option>
					<option value="size-asc">Sort: smallest first</option>
				</select>
				<label class="sr-only" for="fav-person-filter">Filter favorites by person</label>
				<select id="fav-person-filter" aria-label="Filter favorites by person" value={filters.person || ''} onchange={(event) => changeFilter('person', event.currentTarget.value)}>
					<option value="">All people</option>
					{#each personOptions as person (person)}<option value={person}>{person}</option>{/each}
				</select>
				<!-- Only worth offering when favorites come from more than one place. -->
				{#if sourceOptions.length > 1 || filters.source}
				<label class="sr-only" for="fav-source-filter">Filter favorites by source</label>
				<select id="fav-source-filter" aria-label="Filter favorites by source" value={filters.source || ''} onchange={(event) => changeFilter('source', event.currentTarget.value)}>
					<option value="">All sources</option>
					{#each sourceOptions as source (source)}<option value={source}>{source}</option>{/each}
				</select>
				{/if}
				<label class="sr-only" for="fav-date-filter">Filter favorites by date</label>
				<select id="fav-date-filter" aria-label="Filter favorites by date" value={filters.date} onchange={(event) => changeFilter('date', event.currentTarget.value)}>
					{#each DATE_OPTIONS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
				</select>
				<div id="fav-type-filter" class="tag-list-bar favorites-type-filter" aria-label="Filter favorites by media type">
					<span class="filter-group-label" aria-hidden="true">Type</span>
					{#each TYPE_OPTIONS as option (option.value)}
						<button class="tag-chip" class:active={filters.type === (option.value || null)} type="button" aria-pressed={filters.type === (option.value || null)} onclick={() => changeFilter('type', option.value)}>{option.label}</button>
					{/each}
				</div>
				<SizeFilter range={filters} onchange={changeSize} />
			</div>
		</details>

		<ActiveFilters id="favorites-active-filters" clearId="favorites-clear-filters" pills={activeFilters} onRemove={removeFilter} onClear={clearFilters} />
		<div class="favorites-summary-row">
			<p id="favorites-summary" aria-live="polite">{summary}</p>
		</div>

		{#if pageError}<p class="auth-error" role="alert">{pageError}</p>{/if}
		{#if loading && !favoriteFiles.length}
			<section class="media-grid" aria-label="Loading favorites" aria-busy="true">
				{#each Array.from({ length: 8 }) as _, index (index)}
					<div class="media-card skeleton-card" aria-hidden="true"><div class="skeleton-block skeleton-thumb"></div><div class="skeleton-block skeleton-line"></div></div>
				{/each}
			</section>
		{:else if !favoriteFiles.length}
			<p id="fav-empty-state" class="empty-state" role="status">{pageError ? 'Favorites could not be loaded.' : 'No favorites yet — click the star on any media card.'}</p>
			{#if !pageError}
				<div class="empty-state-actions"><a href="/library">Browse Library</a></div>
			{/if}
		{:else if !visibleFiles.length}
			<p id="fav-empty-state" class="empty-state" role="status">No favorites match the selected filters.</p>
		{:else}
			<section id="fav-media-grid" class="media-grid" aria-label="Favorite media" aria-busy={loading}>
				{#each visibleFiles as file (file.url)}
					<MediaCard
						{file}
						{showsSize}
						onOpen={openMedia}
						favorite={{ isFavorite: (item) => favoriteUrls.includes(item.url), onToggle: (item) => toggleFavorite(item.url) }}
						onTagClick={(tag) => void openLibraryTag(tag)}
					/>
				{/each}
			</section>
		{/if}
	{/if}
	{#if toastMessage}<div class="toast-container"><div class:toast-error={toastIsError} class="toast" role={toastIsError ? 'alert' : 'status'}><span>{toastMessage}</span><button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={() => (toastMessage = '')}>×</button></div></div>{/if}
</main>

<style>
	.favorites-filters {
		margin-bottom: 12px;
	}

	.favorites-filters summary {
		width: fit-content;
	}

	.favorites-summary-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		margin-bottom: 14px;
		color: var(--muted);
		font-size: 11px;
	}

	.favorites-summary-row p {
		margin: 0;
	}

	@media (max-width: 768px) {
		.favorites-toolbar > select {
			flex: 1 1 150px;
			min-width: 0;
		}
	}
</style>
