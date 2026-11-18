<script>
	// @ts-nocheck
	import { goto } from '$app/navigation';
	import { onMount, tick } from 'svelte';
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

	let auth = $state({ loading: true, configured: false, authenticated: false, via: null });
	let authRequired = $state(false);
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);
	let pageError = $state('');
	let toastMessage = $state('');
	let toastIsError = $state(false);
	let toastTimer;
	let loading = $state(false);
	let favoriteRequestId = 0;
	let allFavoriteFiles = $state([]);
	let favoriteUrls = $state([]);
	let filters = $state({ sort: 'date-desc', person: null, source: null, date: '', type: null });

	let favoriteFiles = $derived(allFavoriteFiles.filter((file) => favoriteUrls.includes(file.url)));
	let personOptions = $derived(
		[...new Set(favoriteFiles.map(favoritePersonLabel))].sort((a, b) => a.localeCompare(b))
	);
	let sourceOptions = $derived(
		[...new Set(favoriteFiles.map(favoriteSourceLabel))].sort((a, b) => a.localeCompare(b))
	);
	let visibleFiles = $derived.by(() => {
		let files = favoriteFiles;
		if (filters.type) files = files.filter((file) => file.type === filters.type);
		if (filters.person) files = files.filter((file) => favoritePersonLabel(file) === filters.person);
		if (filters.source) files = files.filter((file) => favoriteSourceLabel(file) === filters.source);
		if (filters.date) files = files.filter(matchesDateFilter);
		files = [...files];
		if (filters.sort === 'date-asc') files.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
		else if (filters.sort === 'person') files.sort((a, b) => favoritePersonLabel(a).localeCompare(favoritePersonLabel(b)));
		else files.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
		return files;
	});
	let hasFilters = $derived(Boolean(filters.type || filters.person || filters.source || filters.date));
	let summary = $derived(
		`${visibleFiles.length} of ${favoriteFiles.length} favorite${favoriteFiles.length === 1 ? '' : 's'}`
	);

	function favoritePersonLabel(file) {
		return file.author?.handle || file.author?.name || 'Unknown';
	}

	function favoriteSourceLabel(file) {
		if (!file.sourceUrl) return 'Local media';
		const match = String(file.sourceUrl).match(/^https?:\/\/([^/]+)/i);
		return match ? match[1].replace(/^www\./, '') : 'Other source';
	}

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

	function readBrowseState() {
		try {
			const value = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
			return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	}

	function restoreBrowseState(saved = readBrowseState()) {
		filters = {
			sort: ['date-desc', 'date-asc', 'person'].includes(saved.favSort) ? saved.favSort : 'date-desc',
			person: typeof saved.favPersonFilter === 'string' ? saved.favPersonFilter : null,
			source: typeof saved.favSourceFilter === 'string' ? saved.favSourceFilter : null,
			date: DATE_OPTIONS.some((item) => item.value === saved.favDateFilter) ? saved.favDateFilter : '',
			type: ['image', 'video'].includes(saved.favTypeFilter) ? saved.favTypeFilter : null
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
					scrollY: window.scrollY || 0
				})
			);
		} catch {
			// Browsing still works if session storage is unavailable.
		}
	}

	function changeFilter(key, value) {
		filters[key] = value || null;
		if (key === 'sort' || key === 'date') filters[key] = value;
		saveBrowseState();
	}

	function clearFilters() {
		filters = { ...filters, person: null, source: null, date: '', type: null };
		saveBrowseState();
	}

	function handleApiError(error) {
		if (error instanceof ApiError && error.status === 401) {
			authRequired = true;
			pageError = '';
			return;
		}
		pageError = error?.message || 'Rollcall could not complete the request.';
	}

	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}

	async function ensureMediaHelpers() {
		if (!window.__rollcallDetailHelpers) {
			window.__rollcallDetailHelpers = (async () => {
				for (const src of ['/common.js', '/lightbox.js']) {
					await new Promise((resolve, reject) => {
						const script = document.createElement('script');
						script.src = src;
						script.onload = resolve;
						script.onerror = () => reject(new Error(`Could not load ${src}`));
						document.body.appendChild(script);
					});
				}
			})();
		}
		await window.__rollcallDetailHelpers;
	}

	function routePersonLink(event) {
		const target = event.target;
		if (!(target instanceof Element)) return;
		const link = target.closest('a[href^="/person.html?id="]');
		if (!link) return;
		const personId = new URL(link.href, window.location.origin).searchParams.get('id');
		if (personId) link.href = `/person/${encodeURIComponent(personId)}`;
	}

	function renderFavoriteCard(node, file) {
		let currentFile = file;
		const render = () => {
			if (typeof window.buildMediaCard !== 'function') return;
			const card = window.buildMediaCard(currentFile, {
				onOpen: (selectedFile) => void openMedia(selectedFile),
				favorite: {
					isFavorite: (selectedFile) => favoriteUrls.includes(selectedFile.url),
					onToggle: (selectedFile) => toggleFavorite(selectedFile.url)
				},
				onTagClick: (tag) => void openLibraryTag(tag)
			});
			node.className = card.className;
			node.dataset.url = currentFile.url;
			node.replaceChildren(...Array.from(card.childNodes));
		};
		render();
		return {
			update(nextFile) {
				currentFile = nextFile;
				render();
			},
			destroy() {
				node.replaceChildren();
			}
		};
	}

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
			await ensureMediaHelpers();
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
			authError = error?.message || 'Could not connect to Rollcall.';
		}
	}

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
			authError = error?.message || 'Sign-in failed.';
		} finally {
			authSubmitting = false;
		}
	}

	async function toggleFavorite(url) {
		try {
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
			notify(`Favorite toggle failed: ${error.message}`, true);
			return false;
		}
	}

	async function deleteMediaFile(url) {
		let name = url.split('/').pop() || url;
		try {
			name = decodeURIComponent(name);
		} catch {
			// Keep the raw filename if it contains malformed escaping.
		}
		if (!window.confirm(`Delete "${name}"? This removes the file from disk and cannot be undone.`)) return false;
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
			notify(`Delete failed: ${error.message}`, true);
			return false;
		}
	}

	async function openMedia(file) {
		try {
			await ensureMediaHelpers();
			const index = visibleFiles.findIndex((item) => item.url === file.url);
			window.openLightbox([...visibleFiles], Math.max(0, index), {
				favorite: {
					isFavorite: (url) => favoriteUrls.includes(url),
					onToggleFavorite: toggleFavorite
				},
				delete: { onDelete: deleteMediaFile }
			});
		} catch (error) {
			notify(`Media viewer could not load: ${error.message}`, true);
		}
	}

	onMount(() => {
		const savedBrowseState = readBrowseState();
		restoreBrowseState(savedBrowseState);
		let mounted = true;
		document.addEventListener('click', routePersonLink, true);
		const mediaChanged = (event) => {
			if (!isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) void loadFavoriteMedia();
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		void (async () => {
			await initialize();
			await tick();
			if (mounted && Number.isFinite(savedBrowseState.scrollY)) {
				window.scrollTo(0, savedBrowseState.scrollY);
			}
		})();
		return () => {
			mounted = false;
			favoriteRequestId++;
			clearTimeout(toastTimer);
			document.removeEventListener('click', routePersonLink, true);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			saveBrowseState();
		};
	});
</script>

<svelte:head>
	<title>Favorites · Rollcall</title>
	<meta name="description" content="Browse your saved photos and videos in Rollcall." />
</svelte:head>

<main class="favorites-page">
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
			<h1 id="favorites-heading">Favorites</h1>
			<p>Your saved photos and videos, together in one place.</p>
		</header>

		<div class="tab-toolbar favorites-toolbar">
			<label class="sr-only" for="fav-sort">Sort favorites</label>
			<select id="fav-sort" aria-label="Sort favorites by" value={filters.sort} onchange={(event) => changeFilter('sort', event.currentTarget.value)}>
				<option value="date-desc">Sort: newest first</option>
				<option value="date-asc">Sort: oldest first</option>
				<option value="person">Sort: person A-Z</option>
			</select>
			<label class="sr-only" for="fav-person-filter">Filter favorites by person</label>
			<select id="fav-person-filter" aria-label="Filter favorites by person" value={filters.person || ''} onchange={(event) => changeFilter('person', event.currentTarget.value)}>
				<option value="">All people</option>
				{#each personOptions as person (person)}<option value={person}>{person}</option>{/each}
			</select>
			<label class="sr-only" for="fav-source-filter">Filter favorites by source</label>
			<select id="fav-source-filter" aria-label="Filter favorites by source" value={filters.source || ''} onchange={(event) => changeFilter('source', event.currentTarget.value)}>
				<option value="">All sources</option>
				{#each sourceOptions as source (source)}<option value={source}>{source}</option>{/each}
			</select>
			<label class="sr-only" for="fav-date-filter">Filter favorites by date</label>
			<select id="fav-date-filter" aria-label="Filter favorites by date" value={filters.date} onchange={(event) => changeFilter('date', event.currentTarget.value)}>
				{#each DATE_OPTIONS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
			</select>
		</div>

		<div id="fav-type-filter" class="tag-list-bar favorites-type-filter" aria-label="Filter favorites by media type">
			{#each TYPE_OPTIONS as option (option.value)}
				<button class="tag-chip" class:active={filters.type === (option.value || null)} type="button" aria-pressed={filters.type === (option.value || null)} onclick={() => changeFilter('type', option.value)}>{option.label}</button>
			{/each}
		</div>

		<div class="favorites-summary-row">
			<p id="favorites-summary" aria-live="polite">{summary}</p>
			{#if hasFilters}<button id="favorites-clear-filters" type="button" onclick={clearFilters}>Clear filters</button>{/if}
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
		{:else if !visibleFiles.length}
			<p id="fav-empty-state" class="empty-state" role="status">No favorites match the selected filters.</p>
		{:else}
			<section id="fav-media-grid" class="media-grid" aria-label="Favorite media" aria-busy={loading}>
				{#each visibleFiles as file (file.url)}
					<article class="media-card" use:renderFavoriteCard={file}></article>
				{/each}
			</section>
		{/if}
	{/if}
	{#if toastMessage}<div class="toast-container"><div class:toast-error={toastIsError} class="toast" role={toastIsError ? 'alert' : 'status'}><span>{toastMessage}</span><button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={() => (toastMessage = '')}>×</button></div></div>{/if}
</main>

<style>
	.favorites-page {
		padding: 22px 26px 48px;
	}

	.favorites-toolbar {
		justify-content: flex-start;
		margin-bottom: 12px;
	}

	.favorites-type-filter {
		margin-bottom: 14px;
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
		.favorites-page {
			padding: 16px 12px 36px;
		}

		.favorites-toolbar > select {
			flex: 1 1 150px;
			min-width: 0;
		}
	}
</style>
