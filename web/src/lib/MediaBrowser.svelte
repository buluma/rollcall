<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import { onMount, tick } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { formatTimestamp } from '#lib/media-format.js';
	import PhotoSetBadge from '#lib/PhotoSetBadge.svelte';
	import { refreshPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import ActiveFilters from '#lib/ActiveFilters.svelte';
	import { activePills, LIBRARY_PILLS, resetPill, SEARCH_PILLS } from '#lib/filter-pills.js';
	import SearchFilters from '#lib/SearchFilters.svelte';
	import ScreenLabels from '#lib/ScreenLabels.svelte';
	import { rangeParams } from '#lib/search-filters.js';
	import { coverageLine, quickPickTags, viewSummary } from '#lib/library-summary.js';
	import { canSendToTelegram, fetchTelegramStatus, sendSummary, sendToTelegram, telegramErrorText } from '#lib/telegram.js';
	import {
		filterParamsPresent,
		filtersFromParams,
		filtersToParams,
		LIBRARY_URL_FILTERS,
		SEARCH_URL_FILTERS,
		urlWithFilters
	} from '#lib/url-filters.js';
	import {
		ApiError,
		deleteMediaBatch,
		fetchMediaList,
		getAuthStatus,
		getStoredToken,
		isOwnMediaChange,
		moveVaultMedia,
		notifyMediaChanged,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} LibraryFile */
	/** @typedef {'compact' | 'standard' | 'comfortable'} Density */
	/**
	 * @typedef {object} LibraryFilters
	 * @property {string} search
	 * @property {string | null} tag
	 * @property {string | null} coverage
	 * @property {string | null} type
	 * @property {string} date
	 * @property {string} view
	 * @property {string} sort
	 * @property {string} density
	 * @property {string} vault '' (both, Search only), 'unvaulted' or 'vaulted'.
	 * @property {boolean} smart
	 * @property {string | null} label Search only, like the six below.
	 * @property {number | null} minMb
	 * @property {number | null} maxMb
	 * @property {number | null} minSec
	 * @property {number | null} maxSec
	 * @property {string} from
	 * @property {string} to
	 */
	/** @typedef {{tag: string, count?: number}} MediaTag */
	/** @typedef {{id: string, name?: string, filters?: Record<string, unknown>}} SavedCollection */
	/** @typedef {{id: string, name?: string, slug?: string, fileCount?: number}} VaultPerson */
	/** @typedef {{id: string, originalName?: string, storageName?: string, size: number, deletedAt?: number}} TrashItem */
	/** @typedef {{type: 'header', key: string, label: string, month: string}} HeaderRow */
	/** @typedef {{type: 'cards', key: string, files: LibraryFile[]}} CardsRow */
	/** @typedef {HeaderRow | CardsRow} VirtualRow */
	/** @typedef {{y: number, height: number, gridTop: number}} Viewport */
	/** @typedef {Record<string, number>} RowMeasurements */

	let { scope = 'library' } = $props();
	let isVault = $derived(scope === 'vault');
	// The Search page (RC-122): Library and Vault together, with size and date
	// ranges. Its filters are kept apart from the ones the Library remembers.
	let isSearch = $derived(scope === 'search');
	let urlFilters = $derived(isSearch ? SEARCH_URL_FILTERS : LIBRARY_URL_FILTERS);
	let pills = $derived(isSearch ? SEARCH_PILLS : LIBRARY_PILLS);
	let browseTab = $derived(isSearch ? 'search' : isVault ? 'vault' : 'photos');
	let browseContextKey = $derived(isSearch ? 'rollcall-search-context-v1' : 'rollcall-browse-context-v1');

	const PAGE_SIZE = 60;
	// Tags this instance's media-changed announcements; it reloads itself.
	const MEDIA_CHANGE_SOURCE = Symbol('media-browser');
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
	const COVERAGE_OPTIONS = [
		{ value: '', label: 'All' },
		{ value: 'faces', label: 'Has faces' },
		{ value: 'no-faces', label: 'No faces' },
		{ value: 'unscanned', label: 'Unscanned' }
	];
	/** @type {Record<Density, {minWidth: number, gap: number, rowHeight: number}>} */
	const DENSITY = {
		compact: { minWidth: 150, gap: 10, rowHeight: 310 },
		standard: { minWidth: 200, gap: 14, rowHeight: 405 },
		comfortable: { minWidth: 260, gap: 18, rowHeight: 510 }
	};

	/** @type {{loading: boolean, configured: boolean, authenticated: boolean, required?: boolean, via: 'token' | 'session' | null}} */
	let auth = $state({ loading: true, configured: false, authenticated: false, via: null });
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

	/** @type {LibraryFilters} */
	let filters = $state({
		search: '',
		tag: null,
		coverage: null,
		type: null,
		date: '',
		view: 'date',
		sort: 'date-desc',
		density: 'standard',
		vault: 'unvaulted',
		smart: false,
		label: null,
		minMb: null,
		maxMb: null,
		minSec: null,
		maxSec: null,
		from: '',
		to: ''
	});
	/** @type {LibraryFile[]} */
	let mediaFiles = $state([]);
	let mediaOffset = $state(0);
	let mediaTotal = $state(0);
	/** @type {Partial<import('#lib/rollcall-api.js').MediaListPage['typeCounts']>} */
	let typeCounts = $state({});
	// Matches on each side of the Vault for the current filters (before the
	// type filter), from /media-list's vaultCounts.
	let vaultCounts = $state(/** @type {{vaulted?: number, unvaulted?: number}} */ ({}));
	/** @type {MediaTag[]} */
	let mediaTags = $state([]);
	/** @type {import('#lib/rollcall-api.js').ScreenLabel[]} */
	let screenLabels = $state([]);
	let tagQuery = $state('');
	/** @type {string[]} */
	let favoriteUrls = $state([]);
	/** @type {Record<string, string>} */
	let personPathsByName = $state({});
	/** @type {Promise<Record<string, string>> | undefined} */
	let personNamesPromise;
	/** @type {SavedCollection[]} */
	let savedCollections = $state([]);
	let selectedCollectionId = $state('');
	let requestedCollectionId = '';
	// The filters are mirrored into the URL (RC-84) only once the first load
	// has applied any ?collection=, so that link isn't dropped before it's read.
	let urlSyncReady = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let urlSyncTimer;
	/** @type {string[]} */
	let selectedUrls = $state([]);
	let selectMode = $state(false);
	let filtersPanelOpen = $state(false);
	let displayPanelOpen = $state(false);
	let collectionsPanelOpen = $state(false);
	let loading = $state(false);
	let loadingMore = $state(false);
	let mediaRequestId = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let searchTimer;

	let vaultConfigured = $state(false);
	let vaultUnlocked = $state(false);
	let vaultLocked = $state(false);
	let vaultPassword = $state('');
	let vaultError = $state('');
	let vaultSubmitting = $state(false);
	/** @type {VaultPerson[]} */
	let vaultPeople = $state([]);
	let vaultPeopleError = $state('');
	let vaultMoving = $state(false);
	let trashOpen = $state(false);
	/** @type {TrashItem[]} */
	let trashItems = $state([]);
	let trashStatus = $state('');
	let restoringId = $state('');
	let trashRequestId = 0;
	let coverageSummary = $state('');
	// Smart search (CLIP): how much of the library has been embedded so far,
	// and the last reason it could not run.
	/** @type {import('#lib/rollcall-api.js').MediaListPage['smart'] | null} */
	let smartCoverage = $state(null);
	let smartError = $state('');
	let smartActive = $derived(filters.smart && Boolean(filters.search.trim()));
	let smartStatus = $derived.by(() => {
		if (!smartActive) return '';
		if (smartError) return smartError;
		if (smartCoverage && smartCoverage.embedded < smartCoverage.total)
			return `Smart search covers ${smartCoverage.embedded.toLocaleString()} of ${smartCoverage.total.toLocaleString()} items so far; the rest are still being indexed.`;
		return '';
	});

	/** @type {HTMLElement | null | undefined} */
	let gridElement;
	/** @type {Viewport} */
	let scrollState = $state({ y: 0, height: 900, gridTop: 0 });
	let columns = $state(3);
	/** @type {RowMeasurements} */
	let rowMeasurements = $state({});
	let scrollRaf = 0;
	let gridGap = $derived(DENSITY[/** @type {Density} */ (filters.density)]?.gap || DENSITY.standard.gap);
	let hasMore = $derived(mediaOffset < mediaTotal);
	let selectedFiles = $derived(mediaFiles.filter((file) => selectedUrls.includes(file.url)));
	let selectedHasLibraryFiles = $derived(selectedFiles.some((file) => !file.vaultId));
	let activeFilters = $derived(activePills({ ...filters, smart: smartActive }, pills));
	let visibleTags = $derived(quickPickTags(mediaTags, filters.tag, 10));
	let typeSummary = $derived(
		viewSummary({
			total: mediaTotal,
			typeCounts,
			// vaultCounts ignore the type filter, so only name the other side
			// when no type is picked.
			elsewhere: filters.type || isSearch ? 0 : (filters.vault === 'vaulted' ? vaultCounts.unvaulted : vaultCounts.vaulted) || 0,
			scope: filters.vault === 'vaulted' ? 'vault' : 'library'
		})
	);

	/**
	 * @param {LibraryFile[]} files @param {string} view @param {string} sort @param {number} columnCount
	 * @returns {VirtualRow[]}
	 */
	function buildVirtualRows(files, view, sort, columnCount) {
		/** @type {VirtualRow[]} */
		const rows = [];
		/** @type {LibraryFile[]} */
		let currentFiles = [];
		let lastDay = null;
		const flush = () => {
			if (!currentFiles.length) return;
			rows.push({ type: 'cards', key: `cards:${currentFiles[0].url}`, files: currentFiles });
			currentFiles = [];
		};
		for (const file of files) {
			const timestamp = Number(file.createdAt);
			const date = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp * 1000) : null;
			const day = date ? `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` : null;
			if (view === 'date' && sort.startsWith('date') && day !== null && day !== lastDay) {
				// day is only non-null when date is.
				const headerDate = /** @type {Date} */ (date);
				flush();
				rows.push({
					type: 'header',
					key: `date:${day}`,
					label: headerDate.toLocaleDateString(undefined, {
						weekday: 'long', month: 'short', day: 'numeric', year: 'numeric'
					}),
					month: headerDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
				});
			}
			lastDay = day;
			currentFiles.push(file);
			if (currentFiles.length >= columnCount) flush();
		}
		flush();
		return rows;
	}

	/** @param {VirtualRow} row @param {RowMeasurements} measured @param {string} density */
	function rowEstimate(row, measured, density) {
		if (measured[row.key]) return measured[row.key];
		return row.type === 'header' ? 50 : (DENSITY[/** @type {Density} */ (density)]?.rowHeight || DENSITY.standard.rowHeight);
	}

	/**
	 * @param {VirtualRow[]} rows @param {number} from @param {number} to
	 * @param {RowMeasurements} measured @param {string} density @param {number} gap
	 */
	function extent(rows, from, to, measured, density, gap) {
		let height = 0;
		for (let index = from; index < to; index++) height += rowEstimate(rows[index], measured, density) + gap;
		return height;
	}

	/**
	 * @param {VirtualRow[]} rows @param {RowMeasurements} measured @param {Viewport} viewport
	 * @param {string} density @param {number} gap
	 */
	function findVisibleWindow(rows, measured, viewport, density, gap) {
		if (!rows.length) return { start: 0, end: -1, top: 0, bottom: 0, month: '' };
		const visibleTop = Math.max(0, viewport.y - viewport.gridTop);
		const startAt = Math.max(0, visibleTop - viewport.height * 1.25);
		const endAt = visibleTop + viewport.height * 2.25;
		let first = 0;
		let cursor = 0;
		while (first < rows.length && cursor + rowEstimate(rows[first], measured, density) + gap < startAt) {
			cursor += rowEstimate(rows[first], measured, density) + gap;
			first++;
		}
		let after = first;
		let endCursor = cursor;
		while (after < rows.length && endCursor < endAt) {
			endCursor += rowEstimate(rows[after], measured, density) + gap;
			after++;
		}
		const start = Math.max(0, first - 4);
		const end = Math.min(rows.length - 1, Math.max(first, after - 1) + 4);
		let month = '';
		let datePosition = 0;
		const dateThreshold = viewport.y - viewport.gridTop + 80;
		for (const row of rows) {
			if (datePosition > dateThreshold) break;
			if (row.type === 'header') month = row.month;
			datePosition += rowEstimate(row, measured, density) + gap;
		}
		return {
			start,
			end,
			top: extent(rows, 0, start, measured, density, gap),
			bottom: extent(rows, end + 1, rows.length, measured, density, gap),
			month
		};
	}

	// Smart results are in similarity order; date grouping would scatter them.
	let effectiveView = $derived(smartActive ? 'grid' : filters.view);
	let virtualRows = $derived.by(() => buildVirtualRows(mediaFiles, effectiveView, filters.sort, columns));
	let virtualWindow = $derived.by(() => findVisibleWindow(
		virtualRows,
		rowMeasurements,
		scrollState,
		filters.density,
		gridGap
	));
	let visibleRows = $derived(virtualRows.slice(virtualWindow.start, virtualWindow.end + 1));
	let showDateIndicator = $derived(
		effectiveView === 'date' && filters.sort.startsWith('date') && Boolean(virtualWindow.month)
	);

	function readBrowseState() {
		try {
			const value = JSON.parse(sessionStorage.getItem(browseContextKey) || '{}');
			return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	}

	function restoreBrowseState() {
		const saved = readBrowseState();
		filters = {
			search: typeof saved.photoSearchTerm === 'string' ? saved.photoSearchTerm : '',
			tag: typeof saved.mediaTagFilter === 'string' ? saved.mediaTagFilter : null,
			coverage: COVERAGE_OPTIONS.some((item) => item.value === saved.mediaCoverageFilter && item.value)
				? saved.mediaCoverageFilter : null,
			type: TYPE_OPTIONS.some((item) => item.value === saved.mediaTypeFilter && item.value)
				? saved.mediaTypeFilter : null,
			date: DATE_OPTIONS.some((item) => item.value === saved.mediaDateFilter)
				? saved.mediaDateFilter : '',
			view: ['date', 'grid'].includes(saved.mediaView) ? saved.mediaView : 'date',
			sort: ['date-desc', 'date-asc', 'name'].includes(saved.mediaSort) ? saved.mediaSort : 'date-desc',
			density: ['compact', 'standard', 'comfortable'].includes(saved.mediaDensity) ? saved.mediaDensity : 'standard',
			vault: isVault ? 'vaulted' : 'unvaulted',
			smart: saved.mediaSmartSearch === true,
			label: null,
			minMb: null,
			maxMb: null,
			minSec: null,
			maxSec: null,
			from: '',
			to: ''
		};
		if (isSearch) {
			const query = new URLSearchParams(typeof saved.searchQuery === 'string' ? saved.searchQuery : '');
			filters = { ...filters, ...filtersFromParams(query, SEARCH_URL_FILTERS) };
		}
		return saved;
	}

	function saveBrowseState() {
		const next = {
			...readBrowseState(),
			activeTab: browseTab,
			...(isSearch && { searchQuery: urlFilterKey(filters) }),
			photoSearchTerm: filters.search,
			mediaSmartSearch: filters.smart,
			mediaTagFilter: filters.tag,
			mediaCoverageFilter: filters.coverage,
			mediaVaultFilter: filters.vault,
			mediaTypeFilter: filters.type,
			mediaDateFilter: filters.date,
			mediaView: filters.view,
			mediaSort: filters.sort,
			mediaDensity: filters.density,
			scrollY: window.scrollY || 0
		};
		try {
			sessionStorage.setItem(browseContextKey, JSON.stringify(next));
		} catch {
			// The view still works if session storage is unavailable.
		}
	}

	// The URL-mirrored filters (RC-84) in canonical form, for comparing states.
	/** @param {Record<string, unknown>} value */
	const urlFilterKey = (value) => filtersToParams(value, urlFilters).toString();

	// A bare ?tag= (Albums, the command palette, a tag chip) is a tag link: it
	// keeps the other filters, unlike a URL describing a whole filtered view.
	/** @param {URLSearchParams} params */
	const isTagLink = (params) =>
		!isSearch && Boolean(params.get('tag')) && LIBRARY_URL_FILTERS.every((def) => def.key === 'tag' || !params.has(def.param));

	// A URL with filter params is the whole filtered view: filters it doesn't
	// name are cleared. Display settings (view, density) stay as they were.
	/** @param {URL} url */
	function applyUrlFilters(url) {
		clearTimeout(searchTimer);
		filters = { ...filters, ...filtersFromParams(url.searchParams, urlFilters) };
		saveBrowseState();
	}

	// Writes the filters (and the open saved collection) into the address bar,
	// replacing the history entry. Typing waits for the search debounce so a
	// search isn't one navigation per keystroke.
	function scheduleUrlSync() {
		clearTimeout(urlSyncTimer);
		const shown = filtersFromParams(new URLSearchParams(window.location.search), urlFilters);
		urlSyncTimer = setTimeout(syncUrl, filters.search === shown.search ? 0 : 300);
	}

	function syncUrl() {
		// Leaving the page (or already heading elsewhere): replacing the entry
		// now would cancel that navigation.
		if (navigating.to && navigating.to.url.pathname !== window.location.pathname) return;
		const current = new URL(window.location.href);
		if (selectedCollectionId) current.searchParams.set('collection', selectedCollectionId);
		else current.searchParams.delete('collection');
		const next = urlWithFilters(current, filters, urlFilters, ['reveal']);
		if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
		// SvelteKit 3 replaced keepFocus/noScroll with reset: false.
		void goto(next, { replace: true, reset: false });
	}

	$effect(() => {
		if (!urlSyncReady) return;
		// Read here so the effect reruns when they change.
		urlFilterKey(filters);
		void selectedCollectionId;
		scheduleUrlSync();
	});

	function resetMeasurements() {
		rowMeasurements = {};
	}

	function syncViewport() {
		if (typeof window === 'undefined') return;
		const width = gridElement?.clientWidth || document.querySelector('.main-content')?.clientWidth || window.innerWidth;
		const size = DENSITY[/** @type {Density} */ (filters.density)] || DENSITY.standard;
		const nextColumns = Math.max(1, Math.floor((width + size.gap) / (size.minWidth + size.gap)));
		if (nextColumns !== columns) {
			columns = nextColumns;
			resetMeasurements();
		}
		scrollState = {
			y: window.scrollY || 0,
			height: window.innerHeight || 900,
			gridTop: gridElement ? gridElement.getBoundingClientRect().top + window.scrollY : 0
		};
	}

	function scheduleViewportSync() {
		requestAnimationFrame(syncViewport);
	}

	/** @param {HTMLElement} node */
	function observeGrid(node) {
		gridElement = node;
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncViewport);
		observer?.observe(node);
		syncViewport();
		return {
			destroy() {
				observer?.disconnect();
				if (gridElement === node) gridElement = null;
			}
		};
	}

	/** @param {HTMLElement} node @param {string} key */
	function measureRow(node, key) {
		if (typeof ResizeObserver === 'undefined') return;
		let rowKey = key;
		const measure = () => {
			const height = Math.ceil(node.getBoundingClientRect().height);
			if (!height || Math.abs((rowMeasurements[rowKey] || 0) - height) < 2) return;
			rowMeasurements = { ...rowMeasurements, [rowKey]: height };
		};
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		measure();
		return {
			/** @param {string} nextKey */
			update(nextKey) {
				rowKey = nextKey;
				measure();
			},
			destroy() {
				observer.disconnect();
			}
		};
	}

	/** @param {HTMLVideoElement} video */
	function previewVideo(video) {
		let hoverToken = 0;
		const onEnter = () => {
			if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
			const token = ++hoverToken;
			video.muted = true;
			video.play().then(() => {
				if (token !== hoverToken) video.pause();
			}).catch(() => {});
		};
		const onLeave = () => {
			hoverToken++;
			video.pause();
			video.currentTime = 0;
			video.muted = true;
		};
		video.addEventListener('mouseenter', onEnter);
		video.addEventListener('mouseleave', onLeave);
		return {
			destroy() {
				video.removeEventListener('mouseenter', onEnter);
				video.removeEventListener('mouseleave', onLeave);
			}
		};
	}

	/** @param {HTMLElement} node */
	function observeLoadMore(node) {
		if (typeof IntersectionObserver === 'undefined') return;
		const observer = new IntersectionObserver(([entry]) => {
			if (entry.isIntersecting && hasMore && !loading && !loadingMore && !vaultLocked) {
				void loadMedia(false);
			}
		}, { rootMargin: '400px' });
		observer.observe(node);
		return { destroy: () => observer.disconnect() };
	}

	/** @param {number} bytes */
	function formatBytes(bytes) {
		if (!Number.isFinite(bytes) || bytes < 0) return '?';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		let unit = 0;
		while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
		return `${bytes.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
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

	// Reads `.message` from whatever was thrown, as `error?.message` did untyped.
	/** @param {unknown} error */
	function errorText(error) {
		return /** @type {{message?: string} | null | undefined} */ (error)?.message;
	}

	/** @param {string} message */
	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}

	/** @param {unknown} value */
	function formatDate(value) {
		const timestamp = Number(value);
		if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Undated';
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(timestamp * 1000));
	}

	/** @param {unknown} value */
	function formatCount(value) {
		if (typeof value !== 'number' || !Number.isFinite(value)) return null;
		if (value < 1000) return String(value);
		if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}K`;
		return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
	}

	/** @param {string} url */
	function filename(url) {
		try {
			return decodeURIComponent(url.split('/').pop() || url);
		} catch {
			return url.split('/').pop() || url;
		}
	}

	/** @param {string} url */
	function thumbnailUrl(url) {
		return url.replace(/^\/media-files\//, '/api/media/thumb/');
	}

	function fileHashtags(description = '') {
		return [...new Set(description.match(/#[\p{L}\p{N}_]+/gu) || [])];
	}

	function plainCaption(description = '') {
		return description.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim();
	}

	/** @param {string} handle */
	function authorHref(handle) {
		const personPath = personPathsByName[handle.toLowerCase()];
		return personPath
			? `/person/${encodeURIComponent(personPath)}`
			: `https://www.tiktok.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
	}

	function rowStyle() {
		return `--library-columns:${columns};--library-gap:${gridGap}px`;
	}

	async function loadMediaTags() {
		try {
			/** @type {{tags?: MediaTag[]}} */
			const result = await requestJson('/api/media/tags');
			mediaTags = result.tags || [];
		} catch (error) {
			mediaTags = [];
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
	}

	// Follows where the search looks (Library, Vault or both), not its other
	// filters, so the tiles stay put while a search is narrowed.
	/** @param {number} requestId */
	async function loadScreenLabels(requestId) {
		/** @type {import('#lib/rollcall-api.js').ScreenLabel[]} */
		let labels = [];
		try {
			const result = await requestJson(`/api/media/screen-labels${filters.vault ? `?vault=${filters.vault}` : ''}`);
			labels = result.labels || [];
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
		if (requestId === mediaRequestId) screenLabels = labels;
	}

	function loadPersonNames() {
		if (!personNamesPromise) {
			personNamesPromise = requestJson('/api/media/persons-names')
				.then((/** @type {{persons?: {id?: string, slug?: string | null, name?: string}[]}} */ result) => {
					/** @type {Record<string, string>} */
					const next = {};
					for (const person of result.persons || []) {
						if (person.name && person.id) next[person.name.toLowerCase()] = person.slug || person.id;
					}
					personPathsByName = next;
					return next;
				})
				.catch((error) => {
					if (error instanceof ApiError && error.status === 401) handleApiError(error);
					return {};
				});
		}
		return personNamesPromise;
	}

	// Throws when the status is unknown: loadMedia reports that as a load error,
	// since a failed check says nothing about whether the Vault is locked.
	async function refreshVaultStatus() {
		/** @type {{configured?: boolean, unlocked?: boolean}} */
		const status = await requestJson('/api/vault/status');
		vaultConfigured = Boolean(status.configured);
		vaultUnlocked = Boolean(status.unlocked);
	}

	async function loadMedia(reset = true) {
		const requestId = ++mediaRequestId;
		const offset = reset ? 0 : mediaOffset;
		pageError = '';
		if (reset) {
			loading = true;
			selectedUrls = [];
			resetMeasurements();
		} else {
			loadingMore = true;
		}
		try {
			// Search needs it too, to say when a locked Vault is left out.
			if (isSearch || filters.vault === 'vaulted') {
				await refreshVaultStatus();
				if (requestId !== mediaRequestId) return;
				if (filters.vault === 'vaulted' && vaultConfigured && !vaultUnlocked) {
					vaultLocked = true;
					screenLabels = [];
					mediaFiles = [];
					mediaOffset = 0;
					mediaTotal = 0;
					typeCounts = {};
					vaultCounts = {};
					vaultPeople = [];
					return;
				}
				if (reset && isVault) {
					vaultPeopleError = '';
					try {
						/** @type {{persons?: VaultPerson[]}} */
						const result = await requestJson('/api/media/vault/persons');
						if (requestId !== mediaRequestId) return;
						vaultPeople = result.persons || [];
					} catch (error) {
						if (requestId !== mediaRequestId) return;
						vaultPeople = [];
						vaultPeopleError = /** @type {Error} */ (error).message;
					}
				}
			} else {
				vaultConfigured = false;
				vaultUnlocked = false;
			}
			vaultLocked = false;
			const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
			if (filters.search.trim()) params.set('search', filters.search.trim());
			if (smartActive) params.set('smart', '1');
			if (filters.tag) params.set('tag', filters.tag);
			if (isSearch && filters.label) params.set('label', filters.label);
			if (filters.coverage) params.set('coverage', filters.coverage);
			if (filters.vault) params.set('vault', filters.vault);
			if (filters.type) params.set('type', filters.type);
			if (filters.sort !== 'date-desc' && !smartActive) params.set('sort', filters.sort);
			if (filters.date) {
				params.set('date', filters.date);
				if (filters.date === 'today') params.set('dateOffset', String(new Date().getTimezoneOffset()));
			}
			if (isSearch) for (const [name, value] of Object.entries(rangeParams(filters))) params.set(name, String(value));
			const result = await fetchMediaList(params);
			if (requestId !== mediaRequestId) return;
			const pageFiles = result.files || [];
			mediaFiles = reset ? pageFiles : [...mediaFiles, ...pageFiles];
			if (pageFiles.some((file) => file.author?.handle)) void loadPersonNames();
			mediaOffset = offset + pageFiles.length;
			mediaTotal = typeof result.total === 'number' ? result.total : mediaFiles.length;
			typeCounts = result.typeCounts || {};
			vaultCounts = result.vaultCounts || {};
			smartCoverage = result.smart || null;
			smartError = '';
			if (reset) await Promise.all([loadMediaTags(), isSearch && loadScreenLabels(requestId)]);
			await tick();
			syncViewport();
		} catch (error) {
			if (requestId !== mediaRequestId) return;
			if (reset) {
				mediaFiles = [];
				mediaOffset = 0;
				mediaTotal = 0;
				typeCounts = {};
				vaultCounts = {};
			}
			vaultLocked = false;
			smartCoverage = null;
			// The sidecar being down only breaks smart search: say so next to
			// the search box instead of replacing the page with an error.
			if (smartActive && error instanceof ApiError && error.status === 503) {
				smartError = 'Smart search is unavailable right now: the faces sidecar did not respond. Turn Smart off to search captions and names.';
				return;
			}
			handleApiError(error);
		} finally {
			if (requestId === mediaRequestId) {
				loading = false;
				loadingMore = false;
			}
		}
	}

	async function loadFavorites() {
		try {
			/** @type {{favorites?: string[]}} */
			const result = await requestJson('/api/media/favorites');
			favoriteUrls = result.favorites || [];
		} catch (error) {
			favoriteUrls = [];
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
	}

	async function loadSavedCollections() {
		try {
			/** @type {{collections?: SavedCollection[]}} */
			const result = await requestJson('/api/media/collections');
			savedCollections = result.collections || [];
		} catch (error) {
			savedCollections = [];
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
	}

	async function loadCoverageSummary() {
		// The totals describe the whole library, not a search.
		if (isSearch) return;
		try {
			const [coverage, totals] = await Promise.all([
				/** @type {Promise<{indexed?: string[], detected?: string[]}>} */ (requestJson('/api/media/face-coverage')),
				fetchMediaList(new URLSearchParams({ limit: '1', offset: '0' }))
			]);
			coverageSummary = coverageLine({
				total: Number.isFinite(totals.total) ? totals.total : null,
				indexed: (coverage.indexed || []).length,
				detected: (coverage.detected || []).length
			});
		} catch (error) {
			coverageSummary = '';
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
	}

	async function loadInitialData(collectionId = '') {
		if (!collectionId) {
			await Promise.all([loadMedia(true), loadFavorites(), loadSavedCollections(), loadCoverageSummary()]);
			urlSyncReady = true;
			return;
		}
		await Promise.all([loadFavorites(), loadSavedCollections(), loadCoverageSummary()]);
		selectedCollectionId = collectionId;
		if (!applyCollection(false)) selectedCollectionId = '';
		urlSyncReady = true;
		await loadMedia(true);
	}

	/** @param {number} restoreScrollY */
	async function initialize(restoreScrollY, collectionId = '') {
		const token = getStoredToken();
		if (token) setStoredToken(token);
		try {
			const status = await getAuthStatus();
			auth = { loading: false, ...status };
			authRequired = Boolean(status.configured && !status.authenticated);
			if (authRequired) return;
			await loadInitialData(collectionId);
			await tick();
			syncViewport();
			if (restoreScrollY > 0) window.scrollTo(0, restoreScrollY);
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
			const status = await getAuthStatus();
			auth = { loading: false, ...status };
			authRequired = Boolean(status.configured && !status.authenticated);
			if (authRequired) {
				authError = 'Sign-in was not accepted.';
				return;
			}
			authPassword = '';
			authToken = '';
			await loadInitialData(requestedCollectionId);
		} catch (error) {
			authError = errorText(error) || 'Sign-in failed.';
		} finally {
			authSubmitting = false;
		}
	}

	/** @param {Event & {currentTarget: HTMLInputElement}} event */
	function scheduleSearch(event) {
		filters.search = event.currentTarget.value;
		saveBrowseState();
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => void loadMedia(true), 300);
	}

	function toggleSmartSearch() {
		filters.smart = !filters.smart;
		smartError = '';
		selectedCollectionId = '';
		saveBrowseState();
		resetMeasurements();
		if (filters.search.trim()) void loadMedia(true);
		document.getElementById('photo-search')?.focus();
	}

	/** @param {'tag' | 'coverage' | 'type' | 'date'} key @param {string} value */
	function changeFilter(key, value) {
		/** @type {Record<string, unknown>} */ (filters)[key] = value || null;
		if (key === 'date') filters = { ...filters, date: value, from: '', to: '' };
		selectedCollectionId = '';
		saveBrowseState();
		void loadMedia(true);
	}

	/** @param {Partial<LibraryFilters>} patch */
	function changeSearch(patch) {
		filters = { ...filters, ...patch };
		saveBrowseState();
		void loadMedia(true);
	}

	/** @param {'view' | 'sort' | 'density'} key @param {string} value */
	function changeDisplay(key, value) {
		filters[key] = value;
		selectedCollectionId = '';
		resetMeasurements();
		saveBrowseState();
		void tick().then(syncViewport);
		if (key === 'sort') void loadMedia(true);
	}

	// A tag chosen from the search box, by exact name (any case, # optional).
	function pickTag() {
		const wanted = tagQuery.trim().toLowerCase().replace(/^#?/, '#');
		const match = mediaTags.find((item) => item.tag.toLowerCase() === wanted);
		if (!match) return;
		tagQuery = '';
		if (filters.tag !== match.tag) setTagFilter(match.tag);
	}

	/** @param {string | null} tag */
	function setTagFilter(tag) {
		filters.tag = filters.tag === tag ? null : tag;
		selectedCollectionId = '';
		saveBrowseState();
		void loadMedia(true);
	}

	/** @param {string} label */
	function pickLabel(label) {
		changeSearch({ label: filters.label === label ? null : label });
	}

	/** @param {string} key */
	function removeFilter(key) {
		if (key === 'search') clearTimeout(searchTimer);
		filters = resetPill(filters, key, pills);
		selectedCollectionId = '';
		saveBrowseState();
		void loadMedia(true);
	}

	function clearFilters() {
		clearTimeout(searchTimer);
		for (const { key } of pills) filters = resetPill(filters, key, pills);
		selectedCollectionId = '';
		saveBrowseState();
		void loadMedia(true);
		document.getElementById('photo-search')?.focus();
	}

	function collectionFilters() {
		return {
			search: filters.search.trim(),
			tag: filters.tag,
			coverage: filters.coverage,
			vault: filters.vault,
			type: filters.type,
			sort: filters.sort,
			date: filters.date
		};
	}

	async function saveCollection() {
		const name = window.prompt('Name this collection');
		if (name === null) return;
		try {
			/** @type {{collection: SavedCollection}} */
			const result = await requestJson('/api/media/collections', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, filters: collectionFilters() })
			});
			savedCollections = [...savedCollections, result.collection];
			selectedCollectionId = result.collection.id;
			notify('Collection saved.');
		} catch (error) {
			handleApiError(error);
		}
	}

	async function deleteCollection() {
		const id = selectedCollectionId;
		if (!id || !window.confirm('Delete this saved collection?')) return;
		try {
			await requestJson(`/api/media/collections/${encodeURIComponent(id)}`, { method: 'DELETE' });
			savedCollections = savedCollections.filter((item) => item.id !== id);
			selectedCollectionId = '';
			notify('Collection deleted.');
		} catch (error) {
			handleApiError(error);
		}
	}

	function applyCollection(refresh = true) {
		const collection = savedCollections.find((item) => item.id === selectedCollectionId);
		if (!collection) return false;
		// Saved filters are validated field by field below.
		const saved = /** @type {Record<string, string>} */ (collection.filters || {});
		const targetScope = saved.vault === 'vaulted' ? 'vault' : 'library';
		if (targetScope !== scope) {
			void goto(`/${targetScope}?collection=${encodeURIComponent(collection.id)}`);
			return true;
		}
		filters = {
			...filters,
			search: saved.search || '',
			tag: typeof saved.tag === 'string' ? saved.tag : null,
			coverage: COVERAGE_OPTIONS.some((item) => item.value === saved.coverage && item.value) ? saved.coverage : null,
			vault: ['vaulted', 'unvaulted'].includes(saved.vault) ? saved.vault : 'unvaulted',
			type: TYPE_OPTIONS.some((item) => item.value === saved.type && item.value) ? saved.type : null,
			sort: ['date-desc', 'date-asc', 'name'].includes(saved.sort) ? saved.sort : 'date-desc',
			date: DATE_OPTIONS.some((item) => item.value === saved.date) ? saved.date : ''
		};
		resetMeasurements();
		saveBrowseState();
		if (refresh) void loadMedia(true);
		return true;
	}

	/** @param {boolean} value */
	function setSelectMode(value) {
		selectMode = value;
		if (!value) selectedUrls = [];
		// Read when selecting starts, so a sign-in or Vault unlock since load counts.
		else loadTelegramStatus();
	}

	/** @param {string} url */
	function toggleSelected(url) {
		selectedUrls = selectedUrls.includes(url)
			? selectedUrls.filter((item) => item !== url)
			: [...selectedUrls, url];
	}

	/** @param {string} url */
	async function toggleFavorite(url) {
		try {
			/** @type {{favorited?: boolean}} */
			const result = await requestJson('/api/media/favorites', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			});
			favoriteUrls = result.favorited
				? [...new Set([...favoriteUrls, url])]
				: favoriteUrls.filter((item) => item !== url);
			return true;
		} catch (error) {
			handleApiError(error);
			notify(`Favorite toggle failed: ${/** @type {Error} */ (error).message}`, true);
			return false;
		}
	}

	async function bulkFavorite() {
		const urls = selectedUrls.filter((url) => !favoriteUrls.includes(url));
		const results = await Promise.all(urls.map((url) => toggleFavorite(url)));
		const failed = results.filter((result) => !result).length;
		setSelectMode(false);
		if (failed) notify(`${failed} file(s) could not be favorited.`, true);
	}

	// Send to Telegram (RC-114): offered once the server has a signed-in session.
	let telegramReady = $state(false);
	let telegramSending = $state(false);
	async function loadTelegramStatus() {
		telegramReady = canSendToTelegram(await fetchTelegramStatus());
	}

	async function bulkSendToTelegram() {
		const urls = [...selectedUrls];
		if (!urls.length || telegramSending) return;
		telegramSending = true;
		try {
			const result = await sendToTelegram(urls);
			setSelectMode(false);
			notify(sendSummary(result));
		} catch (error) {
			handleApiError(error);
			notify(telegramErrorText(error), true);
		} finally {
			telegramSending = false;
		}
	}

	/** @param {boolean} add */
	async function bulkMoveVault(add) {
		const urls = selectedFiles.filter((file) => Boolean(file.vaultId) !== add).map((file) => file.url);
		if (!urls.length) return;
		vaultMoving = true;
		try {
			const { total, skipped, error } = await moveVaultMedia(urls, add);
			setSelectMode(false);
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await loadMedia(true);
			notify(`${add ? 'Added' : 'Returned'} ${total} file${total === 1 ? '' : 's'} to the ${add ? 'Vault' : 'Library'}${skipped ? ` (${skipped} skipped)` : ''}.${error ? ` ${errorText(error)}` : ''}`, Boolean(error));
		} catch (error) {
			handleApiError(error);
			notify(/** @type {Error} */ (error).message, true);
		} finally {
			vaultMoving = false;
		}
	}

	/** @param {VaultPerson} person */
	async function releasePerson(person) {
		vaultMoving = true;
		try {
			await requestJson(`/api/media/vault/persons/${encodeURIComponent(person.id)}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ vaulted: false })
			});
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await loadMedia(true);
			notify(`${person.name || person.id} returned to People.`);
		} catch (error) {
			handleApiError(error);
			notify(/** @type {Error} */ (error).message, true);
		} finally {
			vaultMoving = false;
		}
	}

	async function bulkDelete() {
		const urls = [...selectedUrls];
		if (!urls.length || !window.confirm(`Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? This removes them from disk and cannot be undone.`)) return;
		try {
			const { failed } = await deleteMediaBatch(urls);
			if (failed.length < urls.length) notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await Promise.all([loadCoverageSummary(), loadFavorites(), loadMedia(true)]);
			selectedUrls = failed.filter((url) => mediaFiles.some((file) => file.url === url));
			selectMode = selectedUrls.length > 0;
			if (selectedUrls.length) notify(`${selectedUrls.length} file(s) could not be deleted and remain selected.`, true);
		} catch (error) {
			handleApiError(error);
			notify(`Bulk delete failed: ${/** @type {Error} */ (error).message}`, true);
		}
	}

	/** @param {string} url */
	async function deleteMediaFile(url) {
		const label = filename(url);
		if (!window.confirm(`Delete "${label}"? This removes the file from disk and cannot be undone.`)) return false;
		try {
			await requestJson('/api/media/media', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			});
			selectedUrls = selectedUrls.filter((item) => item !== url);
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await Promise.all([loadCoverageSummary(), loadFavorites(), loadMedia(true)]);
			return true;
		} catch (error) {
			handleApiError(error);
			notify(`Delete failed: ${/** @type {Error} */ (error).message}`, true);
			return false;
		}
	}

	// Duplicates reads and clears this key, so reloading it doesn't rerun the search.
	/** @param {{url: string}} file */
	function searchSimilarImages(file) {
		try {
			sessionStorage.setItem('rollcall-reverse-search-media', file.url);
			void goto('/duplicates');
		} catch {
			void goto(`/duplicates?media=${encodeURIComponent(file.url)}`);
		}
	}

	// "Reveal in Library" links carry the file URL in ?reveal=. Search for that
	// file name with every filter that could hide it cleared. The URL sync then
	// drops the parameter (writing the search in its place) so a reload doesn't
	// reapply it; until the first load it is the mount-time read that matters.
	/** @param {URL} url */
	function applyReveal(url) {
		const reveal = url.searchParams.get('reveal');
		if (!reveal) return false;
		let name = reveal.split('/').pop() || reveal;
		try {
			name = decodeURIComponent(name);
		} catch {
			// Keep the name as given when it isn't valid percent-encoding.
		}
		clearTimeout(searchTimer);
		filters = { ...filters, search: name, tag: null, label: null, coverage: null, type: null, date: '' };
		saveBrowseState();
		if (urlSyncReady) syncUrl();
		return true;
	}

	// Tag links (Albums, the command palette) carry ?tag=. Show everything with
	// that tag: a leftover search would silently narrow it. The tag then stays
	// in the URL as one of the mirrored filters (RC-84).
	/** @param {URL} url */
	function applyTagLink(url) {
		const tag = url.searchParams.get('tag');
		if (!tag) return false;
		clearTimeout(searchTimer);
		filters = { ...filters, search: '', tag };
		selectedCollectionId = '';
		saveBrowseState();
		return true;
	}

	// Links and back/forward within the Library keep this component mounted,
	// so the mount-time check in onMount doesn't see the new URL.
	afterNavigate(({ from, to, type }) => {
		if (!from || !to || from.url.pathname !== to.url.pathname) return;
		if (applyReveal(to.url)) {
			void loadMedia(true);
			return;
		}
		const params = to.url.searchParams;
		const collection = params.get('collection') || '';
		// Our own URL sync, or a link to what is already showing.
		if (urlFilterKey(filtersFromParams(params, urlFilters)) === urlFilterKey(filters) && collection === selectedCollectionId) return;
		if (type !== 'popstate') {
			// A plain /library link (the sidebar) keeps the current filters.
			if (isTagLink(params)) applyTagLink(to.url);
			else if (filterParamsPresent(params, urlFilters)) applyUrlFilters(to.url);
			else return;
		} else {
			// Back/forward: the entry's URL is the whole view it showed.
			applyUrlFilters(to.url);
			selectedCollectionId = savedCollections.some((item) => item.id === collection) ? collection : '';
		}
		resetMeasurements();
		void loadMedia(true);
	});

	// A pending URL write must not land after another page's navigation starts.
	beforeNavigate(({ to }) => {
		if (!to || to.url.pathname !== window.location.pathname) clearTimeout(urlSyncTimer);
	});

	// `startTime` opens a video at that moment, e.g. where a search's
	// on-screen text was seen (RC-73); only the opened item carries it.
	/** @param {LibraryFile} file @param {number | null} [startTime] */
	function openMedia(file, startTime = null) {
		const index = mediaFiles.findIndex((item) => item.url === file.url);
		const files = startTime == null ? mediaFiles : mediaFiles.map((item, i) => (i === index ? { ...item, startTime } : item));
		openViewer(files, Math.max(0, index), {
			favorite: {
				isFavorite: (/** @type {string} */ url) => favoriteUrls.includes(url),
				onToggleFavorite: toggleFavorite
			},
			delete: { onDelete: deleteMediaFile },
			onReverseSearch: searchSimilarImages
		});
	}

	/** @param {string} name */
	function cookieValue(name) {
		const prefix = `${name}=`;
		const part = document.cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith(prefix));
		if (!part) return '';
		try {
			return decodeURIComponent(part.slice(prefix.length));
		} catch {
			return '';
		}
	}

	/** @param {SubmitEvent} event */
	async function unlockVault(event) {
		event.preventDefault();
		vaultSubmitting = true;
		vaultError = '';
		/** @type {Record<string, string>} */
		const headers = { 'Content-Type': 'application/json' };
		const token = getStoredToken();
		if (token) headers['X-Indexer-Token'] = token;
		const csrf = cookieValue('rollcall_csrf');
		if (csrf) headers['X-Rollcall-CSRF'] = csrf;
		try {
			const response = await fetch('/api/vault/unlock', {
				method: 'POST',
				headers,
				body: JSON.stringify({ password: vaultPassword }),
				credentials: 'same-origin'
			});
			const result = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
			vaultPassword = '';
			vaultUnlocked = true;
			// Sets of Vault videos were not mentioned until now.
			void refreshPhotoSetJob();
			await loadMedia(true);
		} catch (error) {
			vaultError = errorText(error) || 'Unlock failed.';
		} finally {
			vaultSubmitting = false;
		}
	}

	async function lockVault() {
		try {
			await requestJson('/api/vault/lock', { method: 'POST' });
			window.dispatchEvent(new Event('rollcall-vault-locked'));
		} catch (error) {
			handleApiError(error);
			notify(`Could not lock the Vault: ${/** @type {Error} */ (error).message}`, true);
		}
	}

	function handleVaultLocked() {
		// Labels and covers may come from Vault files.
		screenLabels = [];
		if (isSearch && filters.vault !== 'vaulted') {
			// Vault files may be among the results; the reload leaves them out.
			mediaFiles = [];
			void loadMedia(true);
			return;
		}
		if (filters.vault !== 'vaulted') return;
		mediaRequestId++;
		loading = false;
		loadingMore = false;
		vaultUnlocked = false;
		vaultLocked = true;
		mediaFiles = [];
		mediaOffset = 0;
		mediaTotal = 0;
		typeCounts = {};
		vaultCounts = {};
		trashOpen = false;
		vaultPeople = [];
		vaultPeopleError = '';
		trashItems = [];
		trashStatus = '';
		trashRequestId++;
	}

	async function toggleVaultTrash() {
		trashOpen = !trashOpen;
		const requestId = ++trashRequestId;
		if (!trashOpen) return;
		trashStatus = 'Loading deleted items…';
		try {
			/** @type {{items?: TrashItem[]}} */
			const result = await requestJson('/api/media/vault/items?deleted=true');
			if (requestId !== trashRequestId) return;
			trashItems = result.items || [];
			trashStatus = trashItems.length ? '' : 'No recently deleted uploads.';
		} catch (error) {
			if (requestId !== trashRequestId) return;
			trashItems = [];
			trashStatus = `Could not load deleted items: ${/** @type {Error} */ (error).message}`;
			handleApiError(error);
		}
	}

	/** @param {string} id */
	async function restoreVaultItem(id) {
		restoringId = id;
		try {
			await requestJson(`/api/media/vault/items/${encodeURIComponent(id)}/restore`, { method: 'POST' });
			await loadMedia(true);
			trashItems = trashItems.filter((item) => item.id !== id);
			trashStatus = 'Item restored and queued for indexing.';
		} catch (error) {
			trashStatus = `Could not restore item: ${/** @type {Error} */ (error).message}`;
			handleApiError(error);
		} finally {
			restoringId = '';
		}
	}

	onMount(() => {
		const saved = restoreBrowseState();
		const sessionFilters = urlFilterKey(filters);
		const url = new URL(window.location.href);
		requestedCollectionId = url.searchParams.get('collection') || '';
		// URL filters (RC-84) win over the session's; with none, the session's
		// filters stay and are written into the URL after the first load.
		const revealed = applyReveal(url);
		if (!revealed && isTagLink(url.searchParams)) applyTagLink(url);
		else if (!revealed && filterParamsPresent(url.searchParams, urlFilters)) applyUrlFilters(url);
		// Scroll back only to the view that was left, e.g. after a reload.
		const sameView = !revealed && urlFilterKey(filters) === sessionFilters;
		const restoreScrollY = !requestedCollectionId && sameView && saved.activeTab === browseTab && Number.isFinite(saved.scrollY) ? saved.scrollY : 0;
		const onScroll = () => {
			if (scrollRaf) return;
			scrollRaf = requestAnimationFrame(() => {
				scrollRaf = 0;
				scrollState = { ...scrollState, y: window.scrollY || 0 };
			});
		};
		const onResize = () => syncViewport();
		window.addEventListener('scroll', onScroll, { passive: true });
		window.addEventListener('resize', onResize);
		window.addEventListener('rollcall-vault-locked', handleVaultLocked);
		const mediaChanged = (/** @type {Event} */ event) => {
			if (isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) return;
			void loadMedia(true);
			void loadCoverageSummary();
			void loadFavorites();
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		void initialize(restoreScrollY, requestedCollectionId);
		return () => {
			mediaRequestId++;
			trashRequestId++;
			clearTimeout(searchTimer);
			clearTimeout(urlSyncTimer);
			clearTimeout(toastTimer);
			if (scrollRaf) cancelAnimationFrame(scrollRaf);
			window.removeEventListener('scroll', onScroll);
			window.removeEventListener('resize', onResize);
			window.removeEventListener('rollcall-vault-locked', handleVaultLocked);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			saveBrowseState();
		};
	});
</script>

<svelte:head>
	<title>{isSearch ? 'Search' : isVault ? 'Vault' : 'Library'} · Rollcall</title>
	<meta name="description" content={isSearch ? 'Search your Rollcall photos and videos by text, type, size, length and date.' : isVault ? 'Browse your Rollcall Vault.' : 'Browse photos and videos in your Rollcall media library.'} />
</svelte:head>

<main class="library-page">
	{#if auth.loading}
		<p class="empty-state" role="status">Connecting to Rollcall…</p>
	{:else if authRequired}
		<section class="auth-panel library-auth-panel" aria-labelledby="library-auth-title">
			<h1 id="library-auth-title">Sign in to {isSearch ? 'search your media' : `view your ${isVault ? 'Vault' : 'Library'}`}</h1>
			<p>Use your Rollcall credentials to browse photos and videos.</p>
			<form onsubmit={submitLogin}>
				{#if auth.configured}
					<label for="library-auth-password">App password</label>
					<input id="library-auth-password" type="password" autocomplete="current-password" bind:value={authPassword} required />
				{:else}
					<label for="library-auth-token">API token</label>
					<input id="library-auth-token" type="password" autocomplete="current-password" bind:value={authToken} required />
				{/if}
				{#if authError}<p class="auth-error" role="alert">{authError}</p>{/if}
				<button class="primary-action" type="submit" disabled={authSubmitting}>{authSubmitting ? 'Signing in…' : 'Sign in'}</button>
			</form>
		</section>
	{:else}
		<header class="workspace-heading">
			<span id="media-scope-label" class="sr-only">{isSearch ? 'Search · Library and Vault' : filters.vault === 'vaulted' ? 'Vault · Vaulted' : 'Library · Unvaulted'}</span>
			<p>{isSearch ? 'Find photos and videos anywhere in Rollcall by text, type, size, length and date.' : filters.vault === 'vaulted' ? 'Media you have moved out of your main library.' : 'Your photos and videos, organized around the people in them.'}</p>
		</header>

		<div class="tab-toolbar library-primary-toolbar">
			<input
				id="photo-search"
				type="search"
				class="search-input"
				placeholder={filters.smart ? 'Describe what is in the picture…' : 'Search media…'}
				aria-label="Search media"
				aria-describedby={smartStatus ? 'smart-search-status' : undefined}
				value={filters.search}
				oninput={scheduleSearch}
			/>
			<button id="smart-search-toggle" class="select-toggle" class:active={filters.smart} type="button" aria-pressed={filters.smart} title="Search by what is in the picture instead of captions and names" onclick={toggleSmartSearch}>Smart</button>
			<div class="tab-toolbar-right">
				{#if filters.vault === 'vaulted' && vaultUnlocked}<button id="vault-lock-btn" type="button" onclick={lockVault}>Lock Vault</button>{/if}
				<button id="media-select-toggle" class:active={selectMode} class="select-toggle" type="button" aria-pressed={selectMode} onclick={() => setSelectMode(!selectMode)}>{selectMode ? 'Cancel' : 'Select'}</button>
			</div>
		</div>

		<div class="library-options">
			{#if !isSearch}<details class="control-panel" bind:open={filtersPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-0">Filters {#if activeFilters.length}<span>({activeFilters.length})</span>{/if}</summary>
			</details>{/if}
			<details class="control-panel" bind:open={displayPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-1">View</summary>
			</details>
			<!-- Collections cannot hold sizes and date ranges; a search is kept as a bookmark. -->
			{#if !isSearch}<details class="control-panel" bind:open={collectionsPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-2">Collections</summary>
			</details>{/if}
			<div class="control-panel-content" id="library-panel-0" hidden={!filtersPanelOpen && !isSearch}>
				<label class="sr-only" for="media-sort">Sort library media</label>
				<select id="media-sort" aria-label="Sort library media" value={filters.sort} onchange={(event) => changeDisplay('sort', event.currentTarget.value)}>
					<option value="date-desc">Sort: newest first</option><option value="date-asc">Sort: oldest first</option><option value="name">Sort: filename A–Z</option>
					{#if isSearch}<option value="size-desc">Sort: largest first</option><option value="size-asc">Sort: smallest first</option><option value="duration-desc">Sort: longest first</option><option value="duration-asc">Sort: shortest first</option>{/if}
				</select>
				<label class="sr-only" for="media-date-filter">Filter media by date</label>
				<select id="media-date-filter" aria-label="Filter media by date" value={filters.date} onchange={(event) => changeFilter('date', event.currentTarget.value)}>
					{#each DATE_OPTIONS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
				</select>
				{#if isSearch}<SearchFilters {filters} onchange={changeSearch} />{/if}
				<div id="media-type-filter" class="tag-list-bar" aria-label="Filter by media type">
					<span class="filter-group-label" aria-hidden="true">Type</span>
					{#each TYPE_OPTIONS as option (option.value)}<button class="tag-chip" class:active={filters.type === (option.value || null)} type="button" aria-pressed={filters.type === (option.value || null)} onclick={() => changeFilter('type', option.value)}>{option.label}</button>{/each}
				</div>
				<div id="media-coverage-filter" class="tag-list-bar" aria-label="Filter by face coverage">
					<span class="filter-group-label" aria-hidden="true">Faces</span>
					{#each COVERAGE_OPTIONS as option (option.value)}<button class="tag-chip" class:active={filters.coverage === (option.value || null)} type="button" aria-pressed={filters.coverage === (option.value || null)} onclick={() => changeFilter('coverage', option.value)}>{option.label}</button>{/each}
				</div>
				{#if mediaTags.length}
					<div id="media-tag-list" class="tag-list-bar">
						{#each visibleTags as item (item.tag)}<button class="tag-chip" class:active={filters.tag === item.tag} type="button" title={`${item.tag} (${item.count})`} onclick={() => setTagFilter(item.tag)}>{item.tag} ({item.count})</button>{/each}
						<label class="sr-only" for="media-tag-search">Find a hashtag</label>
						<input id="media-tag-search" class="tag-search" type="search" list="media-tag-options" placeholder={`Find any of ${mediaTags.length} tags…`} bind:value={tagQuery} onchange={pickTag} />
						<datalist id="media-tag-options">{#each mediaTags as item (item.tag)}<option value={item.tag}>{item.count}</option>{/each}</datalist>
					</div>
				{/if}
			</div>
			<div class="control-panel-content" id="library-panel-1" hidden={!displayPanelOpen}>
				<label class="sr-only" for="media-view">Library media layout</label>
				<select id="media-view" aria-label="Library media layout" value={filters.view} onchange={(event) => changeDisplay('view', event.currentTarget.value)}>
					<option value="date">Group by: date</option><option value="grid">Group by: none</option>
				</select>
				<label class="sr-only" for="media-density">Library grid density</label>
				<select id="media-density" aria-label="Library grid density" value={filters.density} onchange={(event) => changeDisplay('density', event.currentTarget.value)}>
					<option value="compact">Density: compact</option><option value="standard">Density: standard</option><option value="comfortable">Density: comfortable</option>
				</select>
			</div>
			<div class="control-panel-content" id="library-panel-2" hidden={!collectionsPanelOpen}>
				<label class="sr-only" for="saved-collection">Open a saved collection</label>
				<select id="saved-collection" aria-label="Open a saved collection" value={selectedCollectionId} onchange={(event) => { selectedCollectionId = event.currentTarget.value; applyCollection(); }}>
					<option value="">Saved collections</option>
					{#each savedCollections as collection (collection.id)}<option value={collection.id}>{collection.name}</option>{/each}
				</select>
				{#if activeFilters.length}<button id="save-collection-btn" type="button" onclick={saveCollection}>Save these filters</button>{/if}
				{#if selectedCollectionId}<button id="delete-collection-btn" type="button" onclick={deleteCollection}>Delete collection</button>{/if}
			</div>
		</div>

		<ActiveFilters id="library-active-filters" clearId="library-clear-filters" pills={activeFilters} onRemove={removeFilter} onClear={clearFilters} />
		{#if showDateIndicator}<div id="media-date-indicator" class="date-sticky-indicator" aria-hidden="true">{virtualWindow.month}</div>{/if}
		{#if coverageSummary}<section class="toolbar"><span id="coverage" class="coverage">{coverageSummary}</span></section>{/if}
		{#if smartStatus}<p id="smart-search-status" class="coverage" role="status">{smartStatus}</p>{/if}
		{#if isSearch && !filters.vault && vaultConfigured && !vaultUnlocked}<p id="search-vault-note" class="coverage" role="status">The Vault is locked, so its files are left out. Choose Vault to unlock it.</p>{/if}
		<p id="media-type-summary" class="vault-summary" aria-live="polite">{typeSummary}</p>

		{#if isSearch && !vaultLocked}<ScreenLabels labels={screenLabels} active={filters.label} onpick={pickLabel} onresize={() => void tick().then(syncViewport)} />{/if}

		{#if filters.tag}
			<div id="media-tag-filter" class="tag-filter-bar"><span>Filtering by {filters.tag}</span><button type="button" onclick={() => setTagFilter(filters.tag)}>Clear</button></div>
		{/if}
		{#if selectMode && selectedUrls.length}
			<div id="media-bulk-bar" class="bulk-bar">
				<span id="media-bulk-count">{selectedUrls.length} selected</span>
				<button id="media-bulk-favorite" type="button" onclick={bulkFavorite}>★ Favorite</button>
				{#if selectedHasLibraryFiles}<button id="media-bulk-vault" type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(true)}>Add to Vault</button>{/if}
				{#if selectedFiles.some((file) => file.vaultId)}<button type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(false)}>Move to Library</button>{/if}
				{#if telegramReady}<button id="media-bulk-telegram" type="button" disabled={telegramSending} onclick={bulkSendToTelegram}>Send to Telegram</button>{/if}
				<button id="media-bulk-delete" type="button" class="danger" onclick={bulkDelete}>Delete</button>
			</div>
		{/if}

		{#if isVault && !vaultLocked && (vaultPeople.length || vaultPeopleError)}
			<section class="vault-recovery" aria-labelledby="vault-people-heading">
				<h2 id="vault-people-heading">People in Vault</h2>
				{#if vaultPeopleError}<p role="alert">Could not load people in Vault. {vaultPeopleError}</p>{/if}
				<ul class="vault-trash-list">
					{#each vaultPeople as person (person.id)}
						<li class="vault-trash-item">
							<a href={`/person/${encodeURIComponent(person.slug || person.id)}`}>{person.name || person.id}</a>
							<button type="button" disabled={vaultMoving} onclick={() => releasePerson(person)}>Move person to People</button>
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#if vaultLocked}
			<section id="vault-locked-panel" class="vault-lock-panel" aria-labelledby="vault-lock-title">
				<div class="app-dialog-box vault-lock-box">
					<div class="app-dialog-header"><div><h2 id="vault-lock-title">Vault locked</h2><p>Enter the Vault password to view this collection.</p></div></div>
					<form id="vault-unlock-form" onsubmit={unlockVault}>
						<label for="vault-unlock-password">Vault password</label>
						<input id="vault-unlock-password" type="password" autocomplete="current-password" bind:value={vaultPassword} required />
						{#if vaultError}<span id="vault-unlock-status" class="download-status" role="alert">{vaultError}</span>{/if}
						<div class="auth-dialog-actions"><a class="vault-leave" href="/library">Back to library</a><button class="primary-action" type="submit" disabled={vaultSubmitting}>{vaultSubmitting ? 'Unlocking…' : 'Unlock'}</button></div>
					</form>
				</div>
			</section>
		{:else if loading && !mediaFiles.length}
			<section class="media-grid" aria-label="Loading Library media" aria-busy="true">
				{#each Array.from({ length: 8 }) as _, index (index)}<div class="media-card skeleton-card" aria-hidden="true"><div class="skeleton-block skeleton-thumb"></div><div class="skeleton-block skeleton-line"></div></div>{/each}
			</section>
		{:else if pageError && !mediaFiles.length}
			<p class="empty-state" role="alert">Could not load media: {pageError}</p>
			<div class="empty-state-actions"><button type="button" onclick={() => void loadMedia(true)}>Try again</button></div>
		{:else if !mediaFiles.length}
			<p id="media-empty-state" class="empty-state" role="status">{activeFilters.length ? 'No matching media. Clear filters or try another search.' : filters.vault === 'vaulted' ? 'Your Vault is empty. Select media in Library and choose Add to Vault.' : 'Your library is empty. Use Add media to upload photos or videos.'}</p>
		{:else}
			<section
				id="media-grid"
				class="media-grid library-virtual-grid"
				data-density={filters.density}
				aria-label="Library media"
				aria-busy={loading || loadingMore}
				style={`--library-gap:${gridGap}px`}
				use:observeGrid
			>
				{#if virtualWindow.top > 0}<div class="media-grid-spacer" style={`height:${virtualWindow.top}px`} aria-hidden="true"></div>{/if}
				{#each visibleRows as row (row.key)}
					{#if row.type === 'header'}
						<div class="media-date-header library-virtual-item" use:measureRow={row.key}>{row.label}</div>
					{:else}
						<div class="library-media-row library-virtual-item" style={rowStyle()} use:measureRow={row.key}>
							{#each row.files as file (file.url)}
								<article class="media-card" class:selected={selectedUrls.includes(file.url)} data-url={file.url}>
									<div class="media-thumb-wrap">
										{#if selectMode}<input class="media-select-checkbox" type="checkbox" checked={selectedUrls.includes(file.url)} aria-label={`Select ${filename(file.url)}`} onchange={() => toggleSelected(file.url)} />{/if}
										<div class="media-thumb" class:is-video={file.type === 'video'} role="button" tabindex="0" aria-label={selectMode ? `Select ${filename(file.url)}` : `Open ${file.type} ${filename(file.url)}`} onclick={() => selectMode ? toggleSelected(file.url) : void openMedia(file)} onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectMode ? toggleSelected(file.url) : void openMedia(file); } }}>
											{#if file.type === 'video'}<video src={file.url} poster={thumbnailUrl(file.url)} preload="metadata" muted playsinline use:previewVideo></video>
											{:else}<img src={thumbnailUrl(file.url)} alt={filename(file.url)} loading="lazy" />{/if}
										</div>
										<PhotoSetBadge url={file.url} />
									</div>
									<div class="media-card-actions">
										<button class="fav-btn" type="button" aria-label={favoriteUrls.includes(file.url) ? 'Remove from favorites' : 'Add to favorites'} aria-pressed={favoriteUrls.includes(file.url)} onclick={() => void toggleFavorite(file.url)}>{favoriteUrls.includes(file.url) ? '★' : '☆'}</button>
									</div>
									<div class="media-card-meta">
										<span>{file.type === 'video' ? 'Video' : 'Photo'} · {formatDate(file.createdAt)}{#if isSearch && file.size !== undefined}{` · ${formatBytes(file.size)}`}{/if}{#if isSearch && file.duration}{` · ${formatTimestamp(file.duration)}`}{/if}</span>
										{#if file.textMatch}
											{@const at = file.type === 'video' ? formatTimestamp(file.textMatch.t) : null}
											<div class="media-text-match"><span class="media-text-match-snippet" title={`On screen: ${file.textMatch.snippet}`}>“{file.textMatch.snippet}”</span>{#if at}<button class="media-text-match-jump" type="button" aria-label={`Play ${filename(file.url)} from ${at}, where this text appears`} onclick={() => void openMedia(file, file.textMatch?.t)}>▶ {at}</button>{/if}</div>
										{/if}
										{#if file.author || file.stats || file.description}
											<details class="person-card-details"><summary>Details &amp; tags</summary>
												{#if file.author}<div class="media-author">{#if file.author.avatarUrl}<img class="media-author-avatar" src={file.author.avatarUrl} alt="" loading="lazy" />{/if}{#if file.author.handle}<a href={authorHref(file.author.handle)} target="_blank" rel="noopener noreferrer">{file.author.handle}</a>{:else}<span>{file.author.name}</span>{/if}</div>{/if}
												{#if file.stats}<div class="media-stats">{#if formatCount(file.stats.likes)}❤ {formatCount(file.stats.likes)} {/if}{#if formatCount(file.stats.comments)}💬 {formatCount(file.stats.comments)} {/if}{#if formatCount(file.stats.shares)}↻ {formatCount(file.stats.shares)} {/if}{#if formatCount(file.stats.plays)}▶ {formatCount(file.stats.plays)}{/if}</div>{/if}
												{#if file.description}<div class="media-description" title={file.description}>{plainCaption(file.description)}</div>{/if}
												{#if fileHashtags(file.description).length}<div class="media-tags">{#each fileHashtags(file.description) as tag (tag)}<button class="tag-chip" type="button" title={tag} onclick={(event) => { event.stopPropagation(); setTagFilter(tag); }}>{tag}</button>{/each}</div>{/if}
											</details>
										{/if}
									</div>
								</article>
							{/each}
						</div>
					{/if}
				{/each}
				{#if virtualWindow.bottom > 0}<div class="media-grid-spacer" style={`height:${virtualWindow.bottom}px`} aria-hidden="true"></div>{/if}
			</section>
		{/if}
		{#if hasMore}<button id="media-load-more" class="load-more" type="button" disabled={loadingMore} use:observeLoadMore onclick={() => void loadMedia(false)}>{loadingMore ? 'Loading…' : 'Load more media'}</button>{/if}
		{#if isVault && !vaultLocked && !loading}
			<section id="vault-recovery" class="vault-recovery">
				<details class="add-media-section">
					<summary>Recently deleted</summary>
					<p>Uploaded vault items can be restored from their recovery copy.</p>
					<button id="vault-trash-toggle" type="button" aria-expanded={trashOpen} onclick={toggleVaultTrash}>{trashOpen ? 'Hide recently deleted' : 'Show recently deleted'}</button>
					{#if trashOpen && trashItems.length}
						<ul id="vault-trash-list" class="vault-trash-list">
							{#each trashItems as item (item.id)}
								<li class="vault-trash-item"><span>{item.originalName} ({formatBytes(item.size)})</span><button type="button" disabled={Boolean(restoringId)} onclick={() => restoreVaultItem(item.id)}>{restoringId === item.id ? 'Restoring…' : 'Restore'}</button></li>
							{/each}
						</ul>
					{/if}
					<span id="vault-trash-status" class="download-status" role="status">{trashStatus}</span>
				</details>
			</section>
		{/if}
	{/if}

	{#if toastMessage}<div class="toast-container"><div class:toast-error={toastIsError} class="toast" role={toastIsError ? 'alert' : 'status'}><span>{toastMessage}</span><button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={() => (toastMessage = '')}>×</button></div></div>{/if}
</main>

<style>
	.vault-lock-panel { position: static; display: flex; justify-content: center; padding: 32px 0; }
	.vault-lock-panel .vault-lock-box { padding: 24px; border: 1px solid var(--border); border-radius: 12px; background: var(--card-bg); }
	.vault-leave { align-self: center; color: var(--text); font-size: 12px; text-decoration: underline; text-underline-offset: 3px; }
	.library-auth-panel {
		max-width: 520px;
		margin: 48px auto;
	}

	.library-auth-panel form,
	.library-auth-panel label {
		display: grid;
		gap: 10px;
	}

	.library-auth-panel input {
		width: 100%;
	}

	.library-primary-toolbar .search-input {
		flex: 1;
		max-width: 560px;
		min-width: 160px;
	}

	.library-virtual-grid {
		display: flex;
		flex-direction: column;
		gap: 0;
	}

	.library-virtual-item {
		margin-bottom: var(--library-gap);
	}

	.library-media-row {
		display: grid;
		grid-template-columns: repeat(var(--library-columns), minmax(0, 1fr));
		gap: var(--library-gap);
	}

	.library-page .media-thumb {
		display: grid;
		place-items: center;
		overflow: hidden;
		border: 0;
		padding: 0;
		width: 100%;
		background: var(--bg);
	}

	.library-page .media-thumb img,
	.library-page .media-thumb video {
		display: block;
		width: 100%;
		aspect-ratio: 9 / 16;
		object-fit: cover;
	}

	.library-page .media-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 5px;
	}

	.library-page .media-tags .tag-chip {
		padding: 2px 6px;
	}

	.vault-lock-box {
		max-width: 520px;
	}
</style>
