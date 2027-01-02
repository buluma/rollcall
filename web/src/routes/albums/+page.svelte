<script>
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import {
		ApiError,
		fetchMediaList,
		getAuthStatus,
		getStoredToken,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';
	import { activePills, SIZE_PILLS } from '#lib/filter-pills.js';
	import FileAlbumsSection from '#lib/FileAlbumsSection.svelte';
	import MomentAlbumsSection from '#lib/MomentAlbumsSection.svelte';
	import ReadyMadeSection from '#lib/ReadyMadeSection.svelte';
	import { formatBytes } from '#lib/media-format.js';
	import { savedSizes } from '#lib/search-filters.js';

	/**
	 * @typedef {object} AlbumFilters
	 * @property {string | null} [search]
	 * @property {string | null} [tag]
	 * @property {string | null} [type]
	 * @property {string | null} [coverage]
	 * @property {string | null} [date]
	 * @property {string | null} [vault]
	 * @property {string | null} [sort]
	 * @property {number | null} [minMb]
	 * @property {number | null} [maxMb]
	 */
	/** @typedef {{id: string, name: string, filters?: AlbumFilters}} SmartAlbum */
	/** @typedef {{x: number, y: number, w: number, h: number}} CoverFace */
	/** @typedef {{width: number, height: number}} CoverSize */
	/**
	 * @typedef {object} TagAlbum
	 * @property {string} tag
	 * @property {number} [count]
	 * @property {boolean} [generic]
	 * @property {number} [recentOrder]
	 * @property {number} [totalSize]
	 * @property {string} coverUrl
	 * @property {number | null} [coverFrame]
	 * @property {CoverFace[]} [coverFaces]
	 * @property {CoverSize | null} [coverSize]
	 */
	/** @typedef {{collections?: SmartAlbum[], counts?: Record<string, number>, recentOrders?: Record<string, number>, sizes?: Record<string, number>}} CollectionsResponse */

	const PAGE_SIZE = 10;
	const DATE_OPTIONS = [
		{ value: '', label: 'Any date' },
		{ value: 'today', label: 'Today' },
		{ value: 'week', label: 'Last 7 days' },
		{ value: 'month', label: 'Last 30 days' },
		{ value: 'older', label: 'Older' },
		{ value: 'on-this-day', label: 'On this day' }
	];
	const DEFAULT_FILTERS = {
		search: '',
		tag: '',
		type: '',
		coverage: '',
		date: '',
		vault: '',
		sort: 'date-desc',
		minMb: null,
		maxMb: null
	};

	/** @type {{loading: boolean, configured: boolean, authenticated: boolean, via: 'token' | 'session' | null, required?: boolean}} */
	let auth = $state({ loading: true, configured: false, authenticated: false, via: null });
	let authRequired = $state(false);
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);
	let loading = $state(false);
	let searchTerm = $state('');
	let sortBy = $state('count');
	/** @type {SmartAlbum[]} */
	let collections = $state([]);
	/** @type {Record<string, number>} */
	let collectionCounts = $state({});
	/** @type {Record<string, number>} */
	let recentOrders = $state({});
	/** @type {Record<string, number>} */
	let collectionSizes = $state({});
	/** @type {TagAlbum[]} */
	let tags = $state([]);
	let collectionError = $state('');
	let tagError = $state('');
	let smartLimit = $state(PAGE_SIZE);
	let hashtagLimit = $state(PAGE_SIZE);
	let genericLimit = $state(PAGE_SIZE);
	let genericOpen = $state(false);
	let formOpen = $state(false);
	let editingAlbumId = $state('');
	let formName = $state('');
	/** @type {AlbumFilters} */
	let formFilters = $state({ ...DEFAULT_FILTERS });
	let formError = $state('');
	let formSaving = $state(false);
	let toastMessage = $state('');
	let toastIsError = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let toastTimer;
	let collectionRequestId = 0;

	/** @type {HTMLDialogElement | undefined} */
	let coverDialog;
	let coverTag = $state('');
	/** @type {import('#lib/rollcall-api.js').MediaFile[]} */
	let coverFiles = $state([]);
	let coverOffset = $state(0);
	let coverTotal = $state(0);
	let coverLoading = $state(false);
	let coverSaving = $state(false);
	let coverStatus = $state('');
	let coverRequestId = 0;

	let filteredCollections = $derived.by(() => {
		const term = searchTerm.trim().toLowerCase();
		const result = collections.filter((collection) => collection.name.toLowerCase().includes(term));
		result.sort((a, b) => {
			if (sortBy === 'name') return a.name.localeCompare(b.name);
			if (sortBy === 'recent') {
				return (recentOrders[a.id] ?? Infinity) - (recentOrders[b.id] ?? Infinity) || a.name.localeCompare(b.name);
			}
			if (sortBy === 'size') return (collectionSizes[b.id] ?? -1) - (collectionSizes[a.id] ?? -1) || a.name.localeCompare(b.name);
			return (collectionCounts[b.id] ?? -1) - (collectionCounts[a.id] ?? -1) || a.name.localeCompare(b.name);
		});
		return result;
	});
	let filteredTags = $derived.by(() => {
		const term = searchTerm.trim().toLowerCase();
		const result = tags.filter((item) => item.tag.toLowerCase().includes(term));
		result.sort((a, b) => {
			if (sortBy === 'name') return a.tag.localeCompare(b.tag);
			if (sortBy === 'recent') {
				return (a.recentOrder ?? Infinity) - (b.recentOrder ?? Infinity) || a.tag.localeCompare(b.tag);
			}
			if (sortBy === 'size') return (b.totalSize ?? -1) - (a.totalSize ?? -1) || a.tag.localeCompare(b.tag);
			return Number(b.count || 0) - Number(a.count || 0) || a.tag.localeCompare(b.tag);
		});
		return result;
	});
	let hashtagTags = $derived(filteredTags.filter((item) => !item.generic));
	let genericTags = $derived(filteredTags.filter((item) => item.generic));
	let visibleCollections = $derived(filteredCollections.slice(0, smartLimit));
	let visibleHashtags = $derived(hashtagTags.slice(0, hashtagLimit));
	let visibleGenericTags = $derived(genericTags.slice(0, genericLimit));
	let searching = $derived(Boolean(searchTerm.trim()));
	let visibleHashtagCount = $derived(`${filteredTags.length} hashtag album${filteredTags.length === 1 ? '' : 's'}`);

	/** @param {AlbumFilters} [filters] */
	function albumCriteria(filters = {}) {
		const parts = [];
		if (filters.vault === 'vaulted') parts.push('Vault');
		else if (filters.vault === 'unvaulted') parts.push('Library');
		if (filters.search) parts.push(`Search: ${filters.search}`);
		if (filters.tag) parts.push(filters.tag);
		if (filters.type) parts.push(filters.type === 'image' ? 'Photos' : 'Videos');
		if (filters.coverage) parts.push(filters.coverage.replaceAll('-', ' '));
		if (filters.date) {
			parts.push(/** @type {Record<string, string>} */ ({ today: 'Today', week: 'Last 7 days', month: 'Last 30 days', older: 'Older', 'on-this-day': 'On this day' })[filters.date]);
		}
		parts.push(...activePills(filters, SIZE_PILLS).map(({ label }) => label));
		return parts.join(' · ') || 'All visible media';
	}

	// Shown while it is what the albums are sorted by.
	/** @param {number | null | undefined} size */
	const totalSize = (size) => (sortBy === 'size' && size != null ? ` · ${formatBytes(size)}` : '');

	/** @param {string} fileUrl */
	function gridThumbUrl(fileUrl) {
		return fileUrl.replace(/^\/media-files\//, '/api/media/thumb/');
	}

	/** @param {TagAlbum} item */
	function coverImageUrl(item) {
		const base = `${gridThumbUrl(item.coverUrl)}?full=1`;
		return item.coverFrame == null ? base : `${base}&frame=${encodeURIComponent(item.coverFrame)}`;
	}

	/** @param {Event & {currentTarget: EventTarget & Element}} event @param {TagAlbum} item */
	function fallbackVideoCover(event, item) {
		if (item.coverFrame == null) return;
		const image = /** @type {HTMLImageElement} */ (event.currentTarget);
		image.style.objectFit = 'contain';
		image.style.objectPosition = 'center';
		image.src = `${gridThumbUrl(item.coverUrl)}?full=1`;
		const backdrop = /** @type {HTMLImageElement | null | undefined} */ (image.parentElement?.querySelector('.album-cover-backdrop'));
		if (backdrop) backdrop.src = image.src;
	}

	/** @param {CoverFace[]} faces @param {CoverSize | null | undefined} size */
	function albumCoverPosition(faces, size) {
		if (
			!size ||
			!Number.isFinite(size.width) ||
			!Number.isFinite(size.height) ||
			size.width <= 0 ||
			size.height <= 0 ||
			!faces.length ||
			faces.some((face) => ![face.x, face.y, face.w, face.h].every(Number.isFinite) || face.w <= 0 || face.h <= 0)
		) return null;
		const left = Math.min(...faces.map((face) => face.x));
		const right = Math.max(...faces.map((face) => face.x + face.w));
		const top = Math.min(...faces.map((face) => face.y));
		const bottom = Math.max(...faces.map((face) => face.y + face.h));
		const { width, height } = size;
		if (left < 0 || top < 0 || right > width || bottom > height) return null;
		const cropWidth = Math.min(width, height * 2);
		const cropHeight = Math.min(height, width / 2);
		const marginX = (right - left) * 0.15;
		const marginTop = (bottom - top) * 0.35;
		const marginBottom = (bottom - top) * 0.15;
		if (right - left + 2 * marginX > cropWidth || bottom - top + marginTop + marginBottom > cropHeight) return null;
		const clamp = (/** @type {number} */ value, /** @type {number} */ min, /** @type {number} */ max) => Math.max(min, Math.min(max, value));
		const cropX = clamp((left + right - cropWidth) / 2, 0, width - cropWidth);
		const cropY = clamp((top + bottom - cropHeight) / 2 - marginTop / 2, 0, height - cropHeight);
		if (
			left - marginX < cropX ||
			right + marginX > cropX + cropWidth ||
			top - marginTop < cropY ||
			bottom + marginBottom > cropY + cropHeight
		) return null;
		return `${width === cropWidth ? 50 : (cropX / (width - cropWidth)) * 100}% ${height === cropHeight ? 50 : (cropY / (height - cropHeight)) * 100}%`;
	}

	/** @param {string} message */
	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}

	/** @param {unknown} error */
	function handleAuthError(error) {
		if (error instanceof ApiError && error.status === 401) {
			authRequired = true;
			authError = '';
			return true;
		}
		return false;
	}

	async function loadAlbums() {
		const requestId = ++collectionRequestId;
		loading = true;
		collectionError = '';
		tagError = '';
		const dateOffset = new Date().getTimezoneOffset();
		const timeZone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
		const [collectionResult, tagResult] = await Promise.allSettled([
			/** @type {Promise<CollectionsResponse | null>} */ (requestJson(`/api/media/collections?withCounts=1&dateOffset=${dateOffset}&timeZone=${timeZone}`)),
			/** @type {Promise<{tags?: TagAlbum[]} | null>} */ (requestJson('/api/media/tags?albumBrowse=1'))
		]);
		if (requestId !== collectionRequestId) return;
		const failed = [collectionResult, tagResult].find(
			(result) => result.status === 'rejected' && result.reason instanceof ApiError && result.reason.status === 401
		);
		if (failed) {
			handleAuthError(/** @type {PromiseRejectedResult} */ (failed).reason);
			loading = false;
			return;
		}
		if (collectionResult.status === 'fulfilled') {
			const data = collectionResult.value || {};
			collections = data.collections || [];
			collectionCounts = data.counts || {};
			recentOrders = data.recentOrders || {};
			collectionSizes = data.sizes || {};
		} else {
			collections = [];
			collectionCounts = {};
			recentOrders = {};
			collectionSizes = {};
			collectionError = collectionResult.reason?.message || 'Could not load smart albums.';
		}
		if (tagResult.status === 'fulfilled') tags = tagResult.value?.tags || [];
		else {
			tags = [];
			tagError = tagResult.reason?.message || 'Could not load hashtag albums.';
		}
		loading = false;
	}

	async function initialize() {
		const token = getStoredToken();
		if (token) setStoredToken(token);
		try {
			auth = { loading: false, ...(await getAuthStatus()) };
			authRequired = Boolean(auth.configured && !auth.authenticated);
			if (!authRequired) await loadAlbums();
		} catch (error) {
			auth = { loading: false, configured: false, authenticated: false, via: null };
			authRequired = true;
			authError = /** @type {{message?: string} | null | undefined} */ (error)?.message || 'Could not connect to Rollcall.';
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
			await loadAlbums();
		} catch (error) {
			authError = /** @type {{message?: string} | null | undefined} */ (error)?.message || 'Sign-in failed.';
		} finally {
			authSubmitting = false;
		}
	}

	function resetLimits() {
		smartLimit = PAGE_SIZE;
		hashtagLimit = PAGE_SIZE;
		genericLimit = PAGE_SIZE;
		if (searchTerm.trim()) genericOpen = true;
	}

	function openNewAlbum() {
		editingAlbumId = '';
		formName = '';
		formFilters = { ...DEFAULT_FILTERS };
		formError = '';
		formOpen = true;
	}

	/** @param {SmartAlbum} collection */
	function editAlbum(collection) {
		editingAlbumId = collection.id;
		formName = collection.name || '';
		formFilters = { ...DEFAULT_FILTERS, ...(collection.filters || {}), vault: collection.filters?.vault || '' };
		formError = '';
		formOpen = true;
	}

	function closeAlbumForm() {
		formOpen = false;
		formError = '';
	}

	/** @param {SubmitEvent} event */
	async function saveAlbum(event) {
		event.preventDefault();
		const name = formName.trim();
		if (!name) return;
		const filters = { ...formFilters, ...savedSizes(formFilters) };
		const tag = filters.tag?.trim();
		filters.tag = tag ? (tag.startsWith('#') ? tag : `#${tag}`) : null;
		for (const key of /** @type {(keyof AlbumFilters)[]} */ (Object.keys(filters))) if (/** @type {unknown} */ (filters[key]) === '') filters[key] = null;
		const id = editingAlbumId;
		formSaving = true;
		formError = '';
		try {
			await requestJson(id ? `/api/media/collections/${encodeURIComponent(id)}` : '/api/media/collections', {
				method: id ? 'PUT' : 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, filters })
			});
			closeAlbumForm();
			await loadAlbums();
		} catch (error) {
			if (!handleAuthError(error)) formError = `Could not save album: ${/** @type {Error} */ (error).message}`;
		} finally {
			formSaving = false;
		}
	}

	/** @param {SmartAlbum} collection */
	async function deleteAlbum(collection) {
		if (!window.confirm(`Delete smart album “${collection.name}”?`)) return;
		try {
			await requestJson(`/api/media/collections/${encodeURIComponent(collection.id)}`, { method: 'DELETE' });
			if (editingAlbumId === collection.id) closeAlbumForm();
			await loadAlbums();
		} catch (error) {
			if (!handleAuthError(error)) notify(`Could not delete album: ${/** @type {Error} */ (error).message}`, true);
		}
	}

	/** @param {SmartAlbum} collection */
	async function openCollection(collection) {
		const id = encodeURIComponent(collection.id);
		if (collection.filters?.vault === 'vaulted') {
			await goto(`/vault?collection=${id}`);
			return;
		}
		await goto(collection.filters?.vault === 'unvaulted' ? `/library?collection=${id}` : `/albums/browse?collection=${id}`);
	}

	/** @param {string} tag */
	async function openTag(tag) {
		await goto(`/albums/browse?tag=${encodeURIComponent(tag)}`);
	}

	/** @param {string} tag */
	function openCoverPicker(tag) {
		coverTag = tag;
		coverFiles = [];
		coverOffset = 0;
		coverTotal = 0;
		coverStatus = '';
		coverDialog?.showModal();
		void loadCoverChoices();
	}

	async function loadCoverChoices() {
		const requestId = ++coverRequestId;
		coverLoading = true;
		coverStatus = coverFiles.length ? '' : 'Loading…';
		try {
			const data = await fetchMediaList(
				`tag=${encodeURIComponent(coverTag)}&limit=100&offset=${coverOffset}`
			);
			if (requestId !== coverRequestId) return;
			coverFiles = [...coverFiles, ...(data.files || [])];
			coverTotal = Number(data.total) || 0;
			coverOffset += (data.files || []).length;
			coverStatus = '';
		} catch (error) {
			if (requestId === coverRequestId && !handleAuthError(error)) {
				coverStatus = `Could not load media: ${/** @type {Error} */ (error).message}`;
			}
		} finally {
			if (requestId === coverRequestId) coverLoading = false;
		}
	}

	/** @param {string | null} url `null` restores the automatic cover. */
	async function saveCover(url) {
		coverSaving = true;
		coverStatus = 'Saving…';
		try {
			await requestJson('/api/media/tags/cover?albumBrowse=1', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ tag: coverTag, url })
			});
			coverRequestId++;
			coverDialog?.close();
			await loadAlbums();
		} catch (error) {
			if (!handleAuthError(error)) coverStatus = `Could not save cover: ${/** @type {Error} */ (error).message}`;
		} finally {
			coverSaving = false;
		}
	}

	function closeCoverPicker() {
		coverRequestId++;
	}

	/** @param {{url: string}} file */
	function mediaFileName(file) {
		const name = file.url.split('/').pop() || file.url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	onMount(() => {
		void initialize();
		const locked = () => {
			tags = [];
			collectionCounts = {};
			collectionSizes = {};
			recentOrders = {};
			closeCoverPicker();
			coverFiles = [];
			coverTag = '';
			coverDialog?.close();
			void loadAlbums();
		};
		window.addEventListener('rollcall-vault-locked', locked);
		window.addEventListener('rollcall-media-changed', loadAlbums);
		return () => {
			window.removeEventListener('rollcall-vault-locked', locked);
			window.removeEventListener('rollcall-media-changed', loadAlbums);
			collectionRequestId++;
			coverRequestId++;
			clearTimeout(toastTimer);
		};
	});
</script>

<svelte:head>
	<title>Albums · Rollcall</title>
	<meta name="description" content="Browse ready-made collections and your own, moment, smart and hashtag albums in Rollcall." />
</svelte:head>

<main class="albums-page" id="tab-albums">
	{#if auth.loading}
		<p class="empty-state" role="status">Connecting to Rollcall…</p>
	{:else if authRequired}
		<section class="auth-panel library-auth-panel" aria-labelledby="albums-auth-title">
			<h1 id="albums-auth-title">Sign in to view Albums</h1>
			<p>Use your Rollcall credentials to browse saved collections and hashtag albums.</p>
			<form onsubmit={submitLogin}>
				{#if auth.configured}
					<label for="albums-auth-password">App password</label>
					<input id="albums-auth-password" type="password" autocomplete="current-password" bind:value={authPassword} required />
				{:else}
					<label for="albums-auth-token">API token</label>
					<input id="albums-auth-token" type="password" autocomplete="current-password" bind:value={authToken} required />
				{/if}
				{#if authError}<p class="auth-error" role="alert">{authError}</p>{/if}
				<button class="primary-action" type="submit" disabled={authSubmitting}>{authSubmitting ? 'Signing in…' : 'Sign in'}</button>
			</form>
		</section>
	{:else}
		<div class="tab-toolbar albums-toolbar">
			<label class="sr-only" for="album-search">Search albums</label>
			<input id="album-search" type="search" class="search-input" placeholder="Search albums…" bind:value={searchTerm} oninput={resetLimits} />
			<label class="album-sort-label" for="album-sort">Sort
				<select id="album-sort" bind:value={sortBy} onchange={resetLimits}>
					<option value="count">Most items</option>
					<option value="recent">Recently updated</option>
					<option value="size">Largest in total</option>
					<option value="name">Name</option>
				</select>
			</label>
		</div>

		<ReadyMadeSection search={searchTerm} />
		<FileAlbumsSection search={searchTerm} />
		<MomentAlbumsSection />

		<section class="album-section" aria-labelledby="smart-albums-heading">
			<h2 id="smart-albums-heading">Smart albums</h2>
			<p class="album-section-intro">Each album automatically shows the media that matches its saved filters.</p>
			{#if !formOpen}<button id="smart-album-new" type="button" class="primary-action" onclick={openNewAlbum}>New smart album</button>{/if}
			{#if formOpen}
				<form id="smart-album-form" class="smart-album-form" onsubmit={saveAlbum}>
					<h3>{editingAlbumId ? 'Edit smart album' : 'New smart album'}</h3>
					<div class="smart-album-fields">
						<label for="smart-album-name">Name
							<input id="smart-album-name" type="text" maxlength="80" required placeholder="e.g. Recent videos" bind:value={formName} />
						</label>
						<label for="smart-album-search">Search
							<input id="smart-album-search" type="search" placeholder="Filename, creator, caption" bind:value={formFilters.search} />
						</label>
						<label for="smart-album-tag">Hashtag
							<input id="smart-album-tag" type="text" placeholder="#tag" bind:value={formFilters.tag} />
						</label>
						<label for="smart-album-type">Media type
							<select id="smart-album-type" bind:value={formFilters.type}>
								<option value="">All media</option><option value="image">Photos</option><option value="video">Videos</option>
							</select>
						</label>
						<label for="smart-album-coverage">Face status
							<select id="smart-album-coverage" bind:value={formFilters.coverage}>
								<option value="">Any status</option><option value="faces">Faces detected</option><option value="no-faces">No faces</option><option value="unscanned">Unscanned</option>
							</select>
						</label>
						<label for="smart-album-date">Date
							<select id="smart-album-date" bind:value={formFilters.date}>
								{#each DATE_OPTIONS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
							</select>
						</label>
						<label for="smart-album-min-size">Above (MB)
							<input id="smart-album-min-size" type="number" min="0" step="any" placeholder="Any size" bind:value={formFilters.minMb} />
						</label>
						<label for="smart-album-max-size">Below (MB)
							<input id="smart-album-max-size" type="number" min="0" step="any" placeholder="Any size" bind:value={formFilters.maxMb} />
						</label>
						<label for="smart-album-vault">Location
							<select id="smart-album-vault" bind:value={formFilters.vault}>
								<option value="">All visible media</option><option value="unvaulted">Library</option><option value="vaulted">Vault</option>
							</select>
						</label>
						<label for="smart-album-sort">Sort
							<select id="smart-album-sort" bind:value={formFilters.sort}>
								<option value="date-desc">Newest first</option><option value="date-asc">Oldest first</option><option value="added">Recently added</option><option value="name">Filename A–Z</option><option value="size-desc">Largest first</option><option value="size-asc">Smallest first</option>
							</select>
						</label>
					</div>
					<div class="smart-album-actions">
						<button id="smart-album-save" type="submit" class="primary-action" disabled={formSaving}>{formSaving ? 'Saving…' : 'Save album'}</button>
						<button id="smart-album-cancel" type="button" onclick={closeAlbumForm}>Cancel</button>
						{#if formError}<span id="smart-album-status" role="alert">{formError}</span>{/if}
					</div>
				</form>
			{/if}
			{#if collectionError}
				<p class="empty-state" role="alert">Could not load smart albums: {collectionError}</p>
			{:else if loading && collections.length === 0}
				<p class="empty-state" role="status">Loading smart albums…</p>
			{:else if filteredCollections.length === 0}
				<p class="empty-state">{searching ? 'No matching smart albums.' : 'No smart albums yet.'}</p>
			{:else}
				<div class="albums-grid" id="smart-albums-grid">
					{#each visibleCollections as collection (collection.id)}
						<article class="album-card smart-album-card">
							<button class="smart-album-open" type="button" aria-label="Open {collection.name}" onclick={() => openCollection(collection)}>
								<h3 title={collection.name}>{collection.name}</h3>
								<p class="smart-album-criteria">{albumCriteria(collection.filters || {})}</p>
								<p class="smart-album-count">{collectionCounts[collection.id] == null ? 'Unlock Vault to see items' : `${collectionCounts[collection.id]} item${collectionCounts[collection.id] === 1 ? '' : 's'}${totalSize(collectionSizes[collection.id])}`}</p>
							</button>
							<div class="smart-album-card-actions">
								<button type="button" class="secondary" onclick={() => editAlbum(collection)}>Edit</button>
								<button type="button" class="danger" onclick={() => deleteAlbum(collection)}>Delete</button>
							</div>
						</article>
					{/each}
				</div>
				{#if visibleCollections.length < filteredCollections.length}
					<button class="secondary album-more" type="button" onclick={() => (smartLimit += PAGE_SIZE)}>Load more smart albums</button>
				{/if}
			{/if}
		</section>

		<section class="album-section" aria-labelledby="hashtag-albums-heading">
			<h2 id="hashtag-albums-heading">Hashtag albums</h2>
			<p class="album-section-intro">Each hashtag automatically groups the photos and videos that use it. <span id="album-result-count" aria-live="polite">{visibleHashtagCount}</span></p>
			{#if tagError}
				<p class="empty-state" role="alert">Could not load hashtags: {tagError}</p>
			{:else if loading && tags.length === 0}
				<p class="empty-state" role="status">Loading hashtag albums…</p>
			{:else if filteredTags.length === 0}
				<p class="empty-state" id="albums-empty-state">{searching ? 'No matching hashtag albums.' : 'No hashtag albums yet.'}</p>
			{:else}
				{#if hashtagTags.length > 0}
					<div class="albums-grid" id="albums-grid">
						{#each visibleHashtags as item (item.tag)}
							{@const focalPosition = albumCoverPosition(item.coverFaces || [], item.coverSize)}
							<div class="tag-album" title={item.tag}>
								<button class="album-card" type="button" title={item.tag} onclick={() => openTag(item.tag)}>
									{#if item.coverUrl}
										<div class="album-cover-frame">
										<img class="album-cover-backdrop" src={coverImageUrl(item)} alt="" loading="lazy" />
										<img class="album-cover" src={coverImageUrl(item)} alt="" loading="lazy" style:object-fit={focalPosition ? 'cover' : undefined} style:object-position={focalPosition || undefined} onerror={(event) => fallbackVideoCover(event, item)} />
										</div>
									{/if}
									<h3>{item.tag}</h3>
									<p>{item.count} item{item.count === 1 ? '' : 's'}{totalSize(item.totalSize)}</p>
								</button>
								<button class="album-cover-change secondary" type="button" aria-label="Change cover for {item.tag}" onclick={() => openCoverPicker(item.tag)}>Change cover</button>
							</div>
						{/each}
					</div>
					{#if visibleHashtags.length < hashtagTags.length}
						<button class="secondary album-more" type="button" onclick={() => (hashtagLimit += PAGE_SIZE)}>Load more albums</button>
					{/if}
				{/if}

				{#if genericTags.length > 0}
					<details id="generic-albums" class="generic-albums" bind:open={genericOpen}>
						<summary id="generic-albums-summary">Generic tags ({genericTags.length})</summary>
						<div class="albums-grid" id="generic-albums-grid">
							{#each visibleGenericTags as item (item.tag)}
								{@const focalPosition = albumCoverPosition(item.coverFaces || [], item.coverSize)}
								<div class="tag-album" title={item.tag}>
									<button class="album-card" type="button" title={item.tag} onclick={() => openTag(item.tag)}>
										{#if item.coverUrl}
											<div class="album-cover-frame">
												<img class="album-cover-backdrop" src={coverImageUrl(item)} alt="" loading="lazy" />
												<img class="album-cover" src={coverImageUrl(item)} alt="" loading="lazy" style:object-fit={focalPosition ? 'cover' : undefined} style:object-position={focalPosition || undefined} onerror={(event) => fallbackVideoCover(event, item)} />
											</div>
										{/if}
										<h3>{item.tag}</h3>
										<p>{item.count} item{item.count === 1 ? '' : 's'}{totalSize(item.totalSize)}</p>
									</button>
									<button class="album-cover-change secondary" type="button" aria-label="Change cover for {item.tag}" onclick={() => openCoverPicker(item.tag)}>Change cover</button>
								</div>
							{/each}
						</div>
						{#if visibleGenericTags.length < genericTags.length}
							<button class="secondary album-more" type="button" onclick={() => (genericLimit += PAGE_SIZE)}>Load more generic albums</button>
						{/if}
					</details>
				{/if}
			{/if}
		</section>
	{/if}

	{#if toastMessage}<p class:error-toast={toastIsError} class="albums-toast" role={toastIsError ? 'alert' : 'status'}>{toastMessage}</p>{/if}

	<dialog class="album-cover-dialog" bind:this={coverDialog} onclose={closeCoverPicker} aria-labelledby="album-cover-title">
		<h2 id="album-cover-title">Choose an album cover</h2>
		<p>Select an item from this album.</p>
		<div id="album-cover-choices" class="album-cover-choices">
			{#each coverFiles as file (file.url)}
				<button class="album-cover-choice" type="button" aria-label="Select {mediaFileName(file)} as cover" disabled={coverSaving} onclick={() => saveCover(file.url)}>
					<img src={`${gridThumbUrl(file.url)}?full=1`} alt="" loading="lazy" />
				</button>
			{/each}
		</div>
		<p id="album-cover-status" role="status">{coverStatus}</p>
		<div class="smart-album-actions">
			<button id="album-cover-more" type="button" disabled={coverLoading || coverSaving} hidden={coverOffset >= coverTotal || coverTotal === 0} onclick={loadCoverChoices}>Load more</button>
			<button id="album-cover-reset" type="button" disabled={coverSaving} onclick={() => saveCover(null)}>Use automatic cover</button>
			<button id="album-cover-close" type="button" disabled={coverSaving} onclick={() => coverDialog?.close()}>Close</button>
		</div>
	</dialog>
</main>

<style>
	.albums-page {
		position: relative;
		min-height: 100%;
	}

	.albums-toast {
		position: fixed;
		z-index: 230;
		right: 20px;
		bottom: 20px;
		max-width: min(420px, calc(100vw - 40px));
		padding: 10px 14px;
		border-radius: 8px;
		background: var(--card-bg);
		border: 1px solid var(--border);
		box-shadow: 0 6px 24px rgba(0, 0, 0, 0.22);
	}

	.albums-toast.error-toast {
		border-color: var(--danger);
	}
</style>
