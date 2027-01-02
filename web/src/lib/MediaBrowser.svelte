<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import { onMount, tick } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { cardPicture, formatBytes, formatTimestamp } from '#lib/media-format.js';
	import AddToAlbum from '#lib/AddToAlbum.svelte';
	import { countFiles, removeFromAlbum } from '#lib/file-albums.js';
	import FileAlbumHeader from '#lib/FileAlbumHeader.svelte';
	import LengthFilter from '#lib/LengthFilter.svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import PhotoSetBadge from '#lib/PhotoSetBadge.svelte';
	import { refreshPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import ActiveFilters from '#lib/ActiveFilters.svelte';
	import { activePills, FAVORITES_PILLS, GALLERY_PILLS, resetPill, SEARCH_PILLS } from '#lib/filter-pills.js';
	import SearchFilters from '#lib/SearchFilters.svelte';
	import SizeFilter from '#lib/SizeFilter.svelte';
	import ScreenLabels from '#lib/ScreenLabels.svelte';
	import { deleteWarning } from '#lib/delete-warning.js';
	import { outdoorsNote, rangeParams, savedSizes } from '#lib/search-filters.js';
	import { appendPage } from '#lib/media-pages.js';
	import { localDay, urlsBetween, withUrls } from '#lib/media-selection.js';
	import { coverageLine, quickPickTags, viewSummary } from '#lib/library-summary.js';
	import { placeMasonry } from '#lib/masonry.js';
	import { canSendToTelegram, fetchTelegramStatus, sendSummary, sendToTelegram, telegramErrorText } from '#lib/telegram.js';
	import {
		albumBrowseUrlFilters,
		filterParamsPresent,
		filtersFromParams,
		filtersToParams,
		FAVORITES_URL_FILTERS,
		GALLERY_URL_FILTERS,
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
		broadcastVaultState,
		notifyMediaChanged,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} LibraryFile */
	/** @typedef {'compact' | 'standard' | 'comfortable'} Density */
	/**
	 * @typedef {object} LibraryFilters
	 * @property {string[]} people Ids, or names in old Favorites links. A file has to show all of them.
	 * @property {boolean} favoritesOnly
	 * @property {string | null} source Favorites only: TikTok, Uploaded or a site's domain.
	 * @property {string} search
	 * @property {string | null} tag
	 * @property {string | null} coverage
	 * @property {string | null} type
	 * @property {string} date
	 * @property {string} view
	 * @property {string} sort
	 * @property {string} density
	 * @property {string} vault '' (both locations), 'unvaulted' or 'vaulted'.
	 * @property {boolean} smart
	 * @property {number | null} minMb
	 * @property {number | null} maxMb
	 * @property {boolean} unwatched Not on Search or Favorites, and lengths not on Favorites.
	 * @property {number | null} minSec
	 * @property {number | null} maxSec
	 * @property {string | null} label Search only, like the three below.
	 * @property {string | null} place 'outdoors' or null.
	 * @property {string} from
	 * @property {string} to
	 */
	/** @typedef {{tag: string, count?: number}} MediaTag */
	/** @typedef {{id: string, name?: string, filters?: Record<string, unknown>}} SavedCollection */
	/** @typedef {{id: string, name?: string, slug?: string, fileCount?: number}} VaultPerson */
	/** @typedef {import('#lib/person-picker.js').PickerPerson} PickerPerson */
	/** @typedef {{type: 'header', key: string, day: string, label: string, month: string, count: number}} HeaderRow */
	/** @typedef {{type: 'cards', key: string, files: LibraryFile[]}} CardsRow */
	/** @typedef {{column: number, top: number, height: number}} Place */
	/** @typedef {{type: 'masonry', key: string, files: LibraryFile[], places: Place[], height: number}} MasonryRow */
	/** @typedef {HeaderRow | CardsRow | MasonryRow} VirtualRow */
	/** @typedef {'portrait' | 'square' | 'masonry' | 'contact'} Layout */
	/** @typedef {{y: number, height: number, gridTop: number}} Viewport */
	/** @typedef {'posted' | 'added' | null} ListDate */
	/** @typedef {Record<string, number>} RowMeasurements */

	const LIBRARY_SORTS = ['date-desc', 'date-asc', 'added', 'name', 'size-desc', 'size-asc'];

	let { scope = 'library', albumId = '' } = $props();
	let layout = $state(/** @type {Layout} */ ('portrait'));
	let collapsed = $state(/** @type {string[]} */ ([]));
	let roster = $state(/** @type {PickerPerson[]} */ ([]));
	let personQuery = $state('');
	let isVault = $derived(scope === 'vault');
	// The Search page (RC-122): Library and Vault together, with size and date
	// ranges. Its filters are kept apart from the ones the Library remembers.
	let isSearch = $derived(scope === 'search');
	// Starred files from both sides of the Vault, with their own filters.
	let isFavorites = $derived(scope === 'favorites');
	// An album of picked files (RC-196), also from both sides of the Vault.
	let isAlbum = $derived(scope === 'album');
	let albumName = $state('');
	let albumBrowse = $derived(scope === 'albumBrowse');
	let bothSides = $derived(isFavorites || isAlbum || albumBrowse);
	// The shared look of the Library, Vault, Favorites and albums.
	let gallery = $derived(!isSearch);
	let pills = $derived(isSearch ? SEARCH_PILLS : isFavorites ? FAVORITES_PILLS : GALLERY_PILLS);
	let browseTab = $derived(isSearch ? 'search' : isVault ? 'vault' : isFavorites ? 'favorites' : albumBrowse ? 'albumBrowse' : isAlbum ? `album:${albumId}` : 'photos');
	let browseContextKey = $derived(isSearch ? 'rollcall-search-context-v1' : 'rollcall-browse-context-v1');

	const PAGE_SIZE = 60;
	// The most files the server gives in one request.
	const MAX_PAGE_SIZE = 200;
	/** @type {{value: Layout, label: string, rects: number[][]}[]} The rects draw the icon, on a 20 by 20 grid. */
	const LAYOUTS = [
		{ value: 'portrait', label: 'Portrait thumbnails', rects: [[5, 2, 10, 16]] },
		{ value: 'square', label: 'Square thumbnails', rects: [[3, 3, 14, 14]] },
		{ value: 'masonry', label: 'Masonry, original shapes', rects: [[2, 2, 7, 10], [2, 14, 7, 4], [11, 2, 7, 5], [11, 9, 7, 9]] },
		{ value: 'contact', label: 'Contact sheet', rects: [2, 8, 14].flatMap((y) => [2, 8, 14].map((x) => [x, y, 4, 4])) }
	];
	// Each star saves the whole list of favorites, so a selection goes in groups.
	const FAVORITES_AT_ONCE = 5;
	// Tags this instance's media-changed announcements; it reloads itself.
	const MEDIA_CHANGE_SOURCE = Symbol('media-browser');
	const DATE_OPTIONS = [
		{ value: '', label: 'Any date' },
		{ value: 'today', label: 'Today' },
		{ value: 'week', label: 'Last 7 days' },
		{ value: 'month', label: 'Last 30 days' },
		{ value: 'older', label: 'Older' },
		{ value: 'on-this-day', label: 'On this day' }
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
	// Tiles of a contact sheet are square and have nothing below them.
	/** @type {Record<Density, {minWidth: number, gap: number}>} */
	const CONTACT_DENSITY = {
		compact: { minWidth: 72, gap: 3 },
		standard: { minWidth: 100, gap: 4 },
		comfortable: { minWidth: 140, gap: 5 }
	};
	// What is below a masonry card, and the line that says where a search matched.
	// The styles use the same heights, so that no card has to be measured.
	const MASONRY_META = 29;
	const MASONRY_MATCH = 20;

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
		people: [], favoritesOnly: false, source: null, unwatched: false,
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
		place: null,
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
	/** @type {string[]} */
	let sources = $state([]);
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
	let requestedCollectionId = $state('');
	let selectedCollection = $derived(savedCollections.find((item) => item.id === selectedCollectionId));
	const albumTag = $derived(albumBrowse && !requestedCollectionId ? page.url.searchParams.get('tag')?.trim() || '' : '');
	const namedAlbum = $derived(selectedCollection ? selectedCollection.name || 'Smart album' : albumTag);
	const searchQuery = $derived(filtersToParams({ ...filters, vault: '' }, SEARCH_URL_FILTERS).toString());
	let scopeName = $derived(isSearch ? 'Search' : isVault ? 'Vault' : isFavorites ? 'Favorites' : albumBrowse ? namedAlbum || 'Album' : isAlbum ? albumName || 'Album' : 'Library');
	let urlFilters = $derived(isSearch ? SEARCH_URL_FILTERS : isFavorites ? FAVORITES_URL_FILTERS : albumBrowse
		? albumBrowseUrlFilters(Boolean(requestedCollectionId), selectedCollection?.filters?.sort)
		: GALLERY_URL_FILTERS);
	let collectionUnavailable = $state(false);
	let collectionLoadFailed = $state(false);
	let collectionRevision = 0;
	// The filters are mirrored into the URL (RC-84) only once the first load
	// has applied any ?collection=, so that link isn't dropped before it's read.
	let urlSyncReady = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let urlSyncTimer;
	// Where our own URL sync is going; filters may change again on the way.
	let syncingTo = '';
	/** @type {string[]} */
	let selectedUrls = $state([]);
	let selectMode = $state(false);
	// Files picked through their day header, which can lie beyond the loaded pages.
	let pickedFiles = $state.raw(/** @type {Record<string, LibraryFile>} */ ({}));
	// Days whose files are being fetched to select them.
	let pendingDays = $state(/** @type {string[]} */ ([]));
	// The last file ticked or cleared; Shift selects from there.
	let selectionAnchor = '';
	// Changes when the selection is dropped, so a late day is not added to the next one.
	let selectionId = 0;
	/** @type {{from: string, add: boolean, before: string[], moved: boolean, x: number, y: number} | null} */
	let drag = null;
	let filtersPanelOpen = $state(false);
	let displayPanelOpen = $state(false);
	let collectionsPanelOpen = $state(false);
	let vaultPeoplePanelOpen = $state(false);
	let loading = $state(false);
	let loadingMore = $state(false);
	let mediaRequestId = 0;
	// The load that last started the list over. Loading more keeps it, so what
	// belongs to the whole list may still arrive after that (RC-209).
	let listRequestId = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let searchTimer;

	let vaultConfigured = $state(/** @type {boolean | null} */ (null));
	let vaultUnlocked = $state(false);
	let vaultLocked = $state(false);
	let vaultPassword = $state('');
	let vaultError = $state('');
	let vaultSubmitting = $state(false);
	/** @type {VaultPerson[]} */
	let vaultPeople = $state([]);
	let vaultPeopleError = $state('');
	let vaultMoving = $state(false);
	// How many deleted files the Vault trash holds; null when unknown.
	/** @type {number | null} */
	let trashCount = $state(null);
	let coverageSummary = $state('');
	// Smart search (CLIP): how much of the library has been embedded so far,
	// and the last reason it could not run.
	/** @type {import('#lib/rollcall-api.js').MediaListPage['smart'] | null} */
	let smartCoverage = $state(null);
	let smartError = $state('');
	/** @type {import('#lib/rollcall-api.js').MediaListPage['outdoors'] | null} */
	let outdoorsCoverage = $state(null);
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
	let gridWidth = $state(900);
	let gridSize = $derived((layout === 'contact' ? CONTACT_DENSITY : DENSITY)[/** @type {Density} */ (filters.density)] || DENSITY.standard);
	let gridGap = $derived(gridSize.gap);
	let columnWidth = $derived((gridWidth - gridGap * (columns - 1)) / columns);
	// A screen of a contact sheet shows hundreds of files.
	let pageSize = $derived(layout === 'contact' ? MAX_PAGE_SIZE : PAGE_SIZE);
	let hasMore = $derived(mediaOffset < mediaTotal);
	let recentlyAdded = $derived(filters.sort === 'added');
	// The date the chosen order goes by; null when it is not by date.
	let chosenDate = $derived(/** @type {ListDate} */ (smartActive ? null : recentlyAdded ? 'added' : filters.sort.startsWith('date') ? 'posted' : null));
	// The same for the files on screen, which stay until another order has
	// loaded. Grouping them by the new one would give a day several headers with
	// one key, and then the grid stops updating.
	let shownDate = $state(/** @type {ListDate} */ (null));
	const dateOf = (/** @type {LibraryFile} */ file) => (shownDate === 'added' ? file.provenance?.arrivedAt : file.createdAt);
	let bulkBarHeight = $state(44);
	// What the selection bar covers at the top of the gallery, below the toolbar.
	let barSpace = $derived(gallery && selectMode && !vaultLocked ? bulkBarHeight + 8 : 0);
	let selectedSet = $derived(new Set(selectedUrls));
	let selectedFiles = $derived.by(() => {
		if (!selectedUrls.length) return [];
		const shown = new Map(mediaFiles.map((file) => [file.url, file]));
		return selectedUrls.flatMap((url) => shown.get(url) || pickedFiles[url] || []);
	});
	let selectedPerDay = $derived.by(() => {
		/** @type {Record<string, number>} */
		const counts = {};
		for (const file of selectedFiles) {
			const day = localDay(dateOf(file));
			if (day) counts[day] = (counts[day] || 0) + 1;
		}
		return counts;
	});
	let selectedHasLibraryFiles = $derived(selectedFiles.some((file) => !file.vaultId));
	let onlyFavorites = $derived(isFavorites || filters.favoritesOnly);
	// People moved to the Vault are left out of the shared list of names.
	let peopleOptions = $derived(/** @type {PickerPerson[]} */ (isVault ? [...roster, ...vaultPeople] : roster));
	// Old Favorites links name the account instead of the person's id.
	const personOf = (/** @type {string} */ value) => peopleOptions.find((item) => item.id === value) || peopleOptions.find((item) => item.name === value);
	let chosenPeople = $derived(filters.people.map(personOf));
	let personNames = $derived(Object.fromEntries(filters.people.map((value, index) => [value, chosenPeople[index]?.name])));
	let otherPeople = $derived(peopleOptions.filter((item) => !chosenPeople.includes(item)));
	let activeFilters = $derived(activePills({ ...filters, personNames, smart: smartActive }, pills));
	let visibleTags = $derived(quickPickTags(mediaTags, filters.tag, 10));
	let typeSummary = $derived(
		viewSummary({
			total: mediaTotal,
			typeCounts,
			// vaultCounts ignore the type filter, so only name the other side
			// when no type is picked.
			elsewhere: filters.type || isSearch || bothSides ? 0 : (filters.vault === 'vaulted' ? vaultCounts.unvaulted : vaultCounts.vaulted) || 0,
			scope: filters.vault === 'vaulted' ? 'vault' : 'library'
		})
	);

	/**
	 * @param {LibraryFile[]} files @param {boolean} byDay @param {number} columnCount
	 * @returns {VirtualRow[]}
	 */
	function buildVirtualRows(files, byDay, columnCount) {
		/** @type {VirtualRow[]} */
		const rows = [];
		/** @type {LibraryFile[]} */
		let currentFiles = [];
		let lastDay = null;
		/** @type {HeaderRow | null} */
		let header = null;
		let loadedCount = 0;
		const flush = () => {
			if (!currentFiles.length) return;
			rows.push(layout === 'masonry' ? masonryRow(currentFiles) : { type: 'cards', key: `cards:${currentFiles[0].url}`, files: currentFiles });
			currentFiles = [];
		};
		for (const file of files) {
			const day = localDay(dateOf(file));
			if (byDay && day !== null && day !== lastDay) {
				const headerDate = new Date(Number(dateOf(file)) * 1000);
				flush();
				header = {
					type: 'header',
					count: 0,
					key: `date:${day}`,
					day,
					label: (shownDate === 'added' ? 'Added ' : '') + headerDate.toLocaleDateString(undefined, {
						weekday: 'long', month: 'short', day: 'numeric', year: 'numeric'
					}),
					month: headerDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
				};
				rows.push(header);
				loadedCount = 0;
			}
			// A file without a post date can sit in the middle of a day.
			if (day) lastDay = day;
			if (day && header) {
				// The day can run past the loaded pages. Files that arrived since the
				// counts were fetched can put more on screen than they say.
				header.count = Math.max(++loadedCount, dayCounts[day] || 0);
				if (collapsed.includes(header.key)) continue;
			}
			currentFiles.push(file);
			// A day of masonry is one row, as its columns end at different heights.
			if (layout !== 'masonry' && currentFiles.length >= columnCount) flush();
		}
		flush();
		return rows;
	}

	/** @param {LibraryFile[]} files @returns {MasonryRow} */
	function masonryRow(files) {
		const heights = files.map((file) =>
			// Without a picture of its own a file shows its square thumbnail.
			Math.round(columnWidth / (file.ratio || 1)) + MASONRY_META + (file.textMatch || file.sceneMatch ? MASONRY_MATCH : 0)
		);
		const { places, height } = placeMasonry(heights, columns, gridGap);
		return {
			type: 'masonry',
			key: `masonry:${files[0].url}`,
			files,
			places: places.map((place, index) => ({ ...place, height: heights[index] })),
			height
		};
	}

	/** @param {VirtualRow} row @param {RowMeasurements} measured @param {string} density */
	function rowEstimate(row, measured, density) {
		if (row.type === 'masonry') return row.height;
		if (layout === 'contact' && row.type === 'cards') return columnWidth;
		if (measured[row.key]) return measured[row.key];
		if (layout === 'square' && row.type === 'cards') return columnWidth + 30;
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
		if (!rows.length) return { start: 0, end: -1, top: 0, bottom: 0, month: '', startAt: 0, endAt: 0 };
		const visibleTop = Math.max(0, viewport.y - viewport.gridTop);
		const margin = viewport.height * (layout === 'contact' ? 0.5 : 1.25);
		const startAt = Math.max(0, visibleTop - margin);
		const endAt = visibleTop + viewport.height + margin;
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
		const dateThreshold = viewport.y - viewport.gridTop + (gallery ? 135 + barSpace : 80);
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
			month,
			startAt,
			endAt
		};
	}

	let showsSize = $derived(isSearch || filters.sort.startsWith('size-') || filters.minMb !== null || filters.maxMb !== null);
	// Smart results are in similarity order; date grouping would scatter them.
	let groupsByDay = $derived(filters.view === 'date' && shownDate !== null);
	let virtualRows = $derived.by(() => buildVirtualRows(mediaFiles, groupsByDay, columns));
	let monthIndex = $state(/** @type {{createdAt:number, offset:number}[]} */ ([]));
	let dayCounts = $state(/** @type {Record<string, number>} */ ({}));
	let pageStart = $state(0);
	let months = $derived(groupsByDay ? monthIndex.map(({createdAt, offset}) => {
		const date = new Date(createdAt * 1000);
		return {
			offset,
			month: date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
			label: date.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
		};
	}) : []);

	/** @param {number} offset @param {string} month */
	function jumpToMonth(offset, month) {
		const index = virtualRows.findIndex((row) => row.type === 'header' && row.month === month);
		if (offset < pageStart || index < 0) {
			void loadMedia(true, offset);
			return;
		}
		const top = scrollState.gridTop + extent(virtualRows, 0, index, rowMeasurements, filters.density, gridGap);
		window.scrollTo({ top: Math.max(0, top - 125 - barSpace) });
	}

	let showBackToTop = $derived(!vaultLocked && mediaFiles.length > 0 && (scrollState.y > 400 || pageStart > 0));

	// After a month jump the list starts at that month, so its top is not the
	// newest file. Loading the start drops a selection, which then stays instead.
	async function backToTop() {
		const fromStart = pageStart > 0 && !selectedUrls.length;
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		window.scrollTo({ top: 0, behavior: reduced || fromStart ? 'auto' : 'smooth' });
		if (fromStart) await loadMedia(true);
	}

	/** @param {Layout} value */
	function changeLayout(value) {
		layout = value;
		resetMeasurements();
		saveBrowseState();
		// The button to load more can still be in view, and is only asked about when it moves.
		void tick().then(syncViewport).then(tick).then(() => recheckLoadMore?.());
	}

	let virtualWindow = $derived.by(() => findVisibleWindow(
		virtualRows,
		rowMeasurements,
		scrollState,
		filters.density,
		gridGap
	));
	let visibleRows = $derived(virtualRows.slice(virtualWindow.start, virtualWindow.end + 1));
	// A day can hold thousands of files, so only the masonry cards near the screen are drawn.
	let shownPlaces = $derived.by(() => {
		/** @type {Record<string, {file: LibraryFile, place: Place}[]>} */
		const shown = {};
		let top = virtualWindow.top;
		for (const row of visibleRows) {
			const rowTop = top;
			top += rowEstimate(row, rowMeasurements, filters.density) + gridGap;
			if (row.type !== 'masonry') continue;
			shown[row.key] = row.files
				.map((file, index) => ({ file, place: row.places[index] }))
				.filter(({ place }) => rowTop + place.top + place.height > virtualWindow.startAt && rowTop + place.top < virtualWindow.endAt);
		}
		return shown;
	});
	let showDateIndicator = $derived(groupsByDay && Boolean(virtualWindow.month));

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
		// A tab from before there were more layouts only says whether it was square.
		layout = (gallery && LAYOUTS.find(({ value }) => value === (saved.libraryLayout ?? (saved.librarySquare === true ? 'square' : '')))?.value) || 'portrait';
		filters = {
			source: null,
			// One id before the filter took several.
			people: gallery ? [saved.libraryPerson ?? []].flat().filter((item) => typeof item === 'string') : [],
			favoritesOnly: gallery && saved.libraryFavorites === true,
			search: typeof saved.photoSearchTerm === 'string' ? saved.photoSearchTerm : '',
			tag: typeof saved.mediaTagFilter === 'string' ? saved.mediaTagFilter : null,
			coverage: COVERAGE_OPTIONS.some((item) => item.value === saved.mediaCoverageFilter && item.value)
				? saved.mediaCoverageFilter : null,
			type: TYPE_OPTIONS.some((item) => item.value === saved.mediaTypeFilter && item.value)
				? saved.mediaTypeFilter : null,
			date: DATE_OPTIONS.some((item) => item.value === saved.mediaDateFilter)
				? saved.mediaDateFilter : '',
			view: ['date', 'grid'].includes(saved.mediaView) ? saved.mediaView : 'date',
			sort: LIBRARY_SORTS.includes(saved.mediaSort) ? saved.mediaSort : 'date-desc',
			density: ['compact', 'standard', 'comfortable'].includes(saved.mediaDensity) ? saved.mediaDensity : 'standard',
			vault: isVault ? 'vaulted' : bothSides ? '' : 'unvaulted',
			smart: saved.mediaSmartSearch === true,
			...savedSizes({ minMb: saved.mediaMinMb, maxMb: saved.mediaMaxMb }),
			unwatched: saved.mediaUnwatched === true,
			minSec: typeof saved.mediaMinSec === 'number' ? saved.mediaMinSec : null,
			maxSec: typeof saved.mediaMaxSec === 'number' ? saved.mediaMaxSec : null,
			label: null,
			place: null,
			from: '',
			to: ''
		};
		if (isSearch) {
			const query = new URLSearchParams(typeof saved.searchQuery === 'string' ? saved.searchQuery : '');
			filters = { ...filters, ...filtersFromParams(query, SEARCH_URL_FILTERS) };
		}
		if (isFavorites) {
			// Shares the layout with the Library, but not its filters.
			const query = new URLSearchParams(typeof saved.favoritesQuery === 'string' ? saved.favoritesQuery : '');
			filters = { ...filters, favoritesOnly: false, unwatched: false, minSec: null, maxSec: null, ...filtersFromParams(query, FAVORITES_URL_FILTERS) };
		}
		// An album opens with all its files. Its filters are only in the address.
		if (isAlbum || albumBrowse) filters = { ...filters, ...filtersFromParams(new URLSearchParams(), urlFilters) };
		return saved;
	}

	function saveBrowseState() {
		const next = {
			...readBrowseState(),
			activeTab: browseTab,
			...(isSearch && { searchQuery: urlFilterKey(filters) }),
			...(isFavorites ? { favoritesQuery: urlFilterKey(filters) } : !isAlbum && !albumBrowse && {
				photoSearchTerm: filters.search,
				mediaSmartSearch: filters.smart,
				mediaTagFilter: filters.tag,
				mediaCoverageFilter: filters.coverage,
				mediaVaultFilter: filters.vault,
				mediaTypeFilter: filters.type,
				mediaDateFilter: filters.date,
				mediaMinMb: filters.minMb,
				mediaMaxMb: filters.maxMb,
				mediaUnwatched: filters.unwatched,
				mediaMinSec: filters.minSec,
				mediaMaxSec: filters.maxSec,
				mediaSort: filters.sort,
				...(gallery && { libraryPerson: filters.people, libraryFavorites: filters.favoritesOnly })
			}),
			mediaView: filters.view,
			mediaDensity: filters.density,
			...(gallery && { libraryLayout: layout }),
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
		!isSearch && !albumBrowse && Boolean(params.get('tag')) && urlFilters.every((def) => def.key === 'tag' || !params.has(def.param));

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
		// The browser address can change before the matching popstate is applied.
		if ((current.searchParams.get('collection') || '') !== requestedCollectionId ||
			(albumBrowse && current.searchParams.get('tag') !== page.url.searchParams.get('tag'))) return;
		if (selectedCollectionId) current.searchParams.set('collection', selectedCollectionId);
		else current.searchParams.delete('collection');
		const legacy = selectedCollectionId
			? GALLERY_URL_FILTERS.filter(({ key }) => key !== 'sort').map(({ param }) => param)
			: [];
		const next = urlWithFilters(current, filters, urlFilters, ['reveal', ...legacy]);
		if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
		// SvelteKit 3 replaced keepFocus/noScroll with reset: false.
		const target = (syncingTo = new URL(next, current).href);
		void goto(next, { replace: true, reset: false }).finally(() => {
			if (syncingTo === target) syncingTo = '';
		});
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
		const size = gridSize;
		const minWidth = gallery && layout !== 'contact' && width < 440 && filters.density !== 'comfortable' ? (filters.density === 'compact' ? 96 : 135) : size.minWidth;
		const nextColumns = Math.max(1, Math.floor((width + size.gap) / (minWidth + size.gap)));
		gridWidth = width;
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
			// These rows have a known height, and there are many of them.
			if (layout === 'contact' && rowKey.startsWith('cards:')) return;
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
		const progress = () => {
			if (!gallery || !Number.isFinite(video.duration) || !video.duration) return;
			const wrap = video.closest('.media-thumb-wrap');
			const badge = wrap?.querySelector('.duration');
			if (badge) badge.textContent = '▶ ' + formatTimestamp(video.duration);
			const line = /** @type {HTMLElement | null} */ (wrap?.querySelector('.playhead'));
			if (line) line.style.width = (video.currentTime / video.duration * 100) + '%';
		};
		/** @param {MouseEvent} event */
		const scrub = (event) => {
			if (!gallery || selectMode || !Number.isFinite(video.duration) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
			const bounds = video.getBoundingClientRect();
			video.currentTime = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * video.duration;
		};
		video.addEventListener('loadedmetadata', progress);
		video.addEventListener('timeupdate', progress);
		video.addEventListener('mousemove', scrub);
		video.addEventListener('mouseenter', onEnter);
		video.addEventListener('mouseleave', onLeave);
		return {
			destroy() {
				video.removeEventListener('loadedmetadata', progress);
				video.removeEventListener('timeupdate', progress);
				video.removeEventListener('mousemove', scrub);
				video.removeEventListener('mouseenter', onEnter);
				video.removeEventListener('mouseleave', onLeave);
			}
		};
	}

	/** @type {(() => void) | null} */
	let recheckLoadMore = null;
	/** @param {HTMLElement} node */
	function observeLoadMore(node) {
		if (typeof IntersectionObserver === 'undefined') return;
		const observer = new IntersectionObserver((entries) => {
			// A busy page can get several at once; only the newest says where it is now.
			if (entries[entries.length - 1].isIntersecting && hasMore && !loading && !loadingMore && !vaultLocked) {
				void loadMedia(false);
			}
		}, { rootMargin: '400px' });
		observer.observe(node);
		// It only reports changes, so a button that is still in view after a load,
		// as in a large window, would never load more. Observing it afresh reports
		// where it is now.
		recheckLoadMore = () => {
			observer.unobserve(node);
			observer.observe(node);
		};
		return {
			destroy: () => {
				recheckLoadMore = null;
				observer.disconnect();
			}
		};
	}

	// Only decorates the link to the trash, so a failure just leaves out the count.
	async function loadTrashCount() {
		const listId = listRequestId;
		/** @type {{total: number} | null} */
		const trash = await requestJson('/api/media/vault/trash?summary=true').catch(() => null);
		if (listId === listRequestId) trashCount = trash?.total ?? null;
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

	/** @param {LibraryFile} file */
	function byline(file) {
		return file.author?.handle ? '@' + file.author.handle.replace(/^@/, '') : file.author?.name || filename(file.url);
	}

	function rowStyle() {
		return `--library-columns:${columns};--library-gap:${gridGap}px`;
	}

	let tagRevision = 0;
	async function loadMediaTags() {
		const current = ++tagRevision;
		try {
			/** @type {{tags?: MediaTag[]}} */
			const result = await requestJson(albumBrowse && filters.vault !== 'unvaulted' ? '/api/media/tags?albumBrowse=1' : '/api/media/tags');
			if (current !== tagRevision) return;
			mediaTags = result.tags || [];
		} catch (error) {
			if (current !== tagRevision) return;
			mediaTags = [];
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
	}

	// Follows where the search looks (Library, Vault or both), not its other
	// filters, so the tiles stay put while a search is narrowed.
	async function loadScreenLabels() {
		const listId = listRequestId;
		/** @type {import('#lib/rollcall-api.js').ScreenLabel[]} */
		let labels = [];
		try {
			const result = await requestJson(`/api/media/screen-labels${filters.vault ? `?vault=${filters.vault}` : ''}`);
			labels = result.labels || [];
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
		}
		if (listId === listRequestId) screenLabels = labels;
	}

	function loadPersonNames() {
		if (!personNamesPromise) {
			/** @type {Promise<Record<string, string>>} */
			const request = requestJson(albumBrowse && filters.vault !== 'unvaulted' ? '/api/media/persons-names?albumBrowse=1' : '/api/media/persons-names')
				.then((/** @type {{persons?: {id?: string, slug?: string | null, name?: string, faceUrl?: string | null, count?: number}[]}} */ result) => {
					// Asked for before the Vault was locked.
					if (request !== personNamesPromise) return {};
					/** @type {Record<string, string>} */
					const next = {};
					for (const person of result.persons || []) {
						if (person.name && person.id) next[person.name.toLowerCase()] = person.slug || person.id;
					}
					if (gallery) roster = (result.persons || []).flatMap(({ id, name, faceUrl, count }) => id ? [{ id, name, faceUrl, count }] : []);
					personPathsByName = next;
					// An old link to someone who is no longer listed shows favorites without them.
					if (isFavorites && chosenPeople.includes(undefined)) changeSearch({ people: filters.people.filter(personOf) });
					return next;
				})
				.catch((error) => {
					if (error instanceof ApiError && error.status === 401) handleApiError(error);
					return {};
				});
			personNamesPromise = request;
		}
		return personNamesPromise;
	}

	/** @param {number} offset @param {number} limit @param {boolean} withIndex Also ask where each month starts and what each day holds. */
	function mediaParams(offset, limit, withIndex) {
		const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
		if (gallery) {
			params.set('gallery', '1');
			if (withIndex && chosenDate) {
				params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
			}
			for (const person of filters.people) params.append('person', person);
			if (onlyFavorites) params.set('favoritesOnly', 'true');
			if (isFavorites && filters.source) params.set('source', filters.source);
			if (albumBrowse) params.set('albumBrowse', '1');
			if (isAlbum) params.set('album', albumId);
		}
		if (filters.search.trim()) params.set('search', filters.search.trim());
		if (smartActive) params.set('smart', '1');
		// Added to the address by hand, to compare a search with and without the
		// extra pictures of long videos (RC-163).
		if (smartActive && new URLSearchParams(window.location.search).get('scenes') === '0') params.set('scenes', '0');
		if (selectedCollectionId) params.set('collection', selectedCollectionId);
		if (albumTag) params.set('albumTag', albumTag);
		if (filters.tag) params.set('tag', filters.tag);
		if (isSearch && filters.label) params.set('label', filters.label);
		if (isSearch && filters.place) params.set('place', filters.place);
		if (filters.coverage) params.set('coverage', filters.coverage);
		if (filters.vault) params.set('vault', filters.vault);
		if (filters.type) params.set('type', filters.type);
		if (filters.unwatched) params.set('unwatched', '1');
		if (filters.sort !== 'date-desc' && !smartActive) params.set('sort', filters.sort);
		if (filters.date) params.set('date', filters.date);
		const dates = [filters.date, selectedCollection?.filters?.date];
		if (dates.includes('today')) params.set('dateOffset', String(new Date().getTimezoneOffset()));
		if (dates.includes('on-this-day')) params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
		for (const [name, value] of Object.entries(rangeParams(filters))) params.set(name, String(value));
		return params;
	}

	/** @param {import('#lib/rollcall-api.js').MediaListPage} result */
	function showCounts(result) {
		mediaTotal = typeof result.total === 'number' ? result.total : mediaFiles.length;
		typeCounts = result.typeCounts || {};
		vaultCounts = result.vaultCounts || {};
		sources = result.sources || [];
	}

	/** @param {import('#lib/rollcall-api.js').MediaListPage} result */
	function showDateIndex(result) {
		monthIndex = result.months || [];
		dayCounts = result.dayCounts || {};
	}

	// Reads what is on screen again after a star or a watched video changed what belongs there,
	// without going back to the top.
	async function refreshShown() {
		if (requestedCollectionId && !urlSyncReady) return;
		if (loading) return loadMedia(true);
		const requestId = ++mediaRequestId;
		const count = Math.max(pageSize, mediaOffset - pageStart);
		const starts = Array.from({ length: Math.ceil(count / MAX_PAGE_SIZE) }, (_, index) => index * MAX_PAGE_SIZE);
		// Keeps scrolling from asking for the next page at an outdated position.
		loadingMore = true;
		try {
			const pages = await Promise.all(starts.map((start) =>
				fetchMediaList(mediaParams(pageStart + start, Math.min(MAX_PAGE_SIZE, count - start), start === 0))
			));
			if (requestId !== mediaRequestId) return;
			const files = pages.reduce((/** @type {LibraryFile[]} */ shown, page) => appendPage(shown, page.files || []), []);
			// The last file after a month jump is gone; there is more before it.
			if (!files.length && pageStart > 0) return loadMedia(true);
			mediaFiles = files;
			mediaOffset = pageStart + files.length;
			selectedUrls = selectedUrls.filter((url) => pickedFiles[url] || files.some((file) => file.url === url));
			showCounts(pages[0]);
			showDateIndex(pages[0]);
			if (files.length) void tick().then(() => recheckLoadMore?.());
		} catch (error) {
			if (requestId === mediaRequestId) handleApiError(error);
		} finally {
			if (requestId === mediaRequestId) loadingMore = false;
		}
	}

	/** @param {boolean} [reset] @param {number} [jumpOffset] */
	async function loadMedia(reset = true, jumpOffset) {
		// Refresh events can arrive before a smart album has resolved its filters.
		if (requestedCollectionId && !urlSyncReady) return;
		const requestId = ++mediaRequestId;
		const offset = reset ? (jumpOffset ?? 0) : mediaOffset;
		const date = chosenDate;
		let gotFiles = false;
		pageError = '';
		if (reset) {
			if (jumpOffset === undefined) listRequestId = requestId;
			loading = true;
			collapsed = [];
			clearSelection();
			resetMeasurements();
		} else {
			loadingMore = true;
		}
		try {
			// Search needs it too, to say when a locked Vault is left out.
			if (isSearch || filters.vault === 'vaulted') {
				// Throws when the status is unknown, which says nothing about whether
				// the Vault is locked.
				/** @type {{configured?: boolean, unlocked?: boolean}} */
				const status = await requestJson('/api/vault/status');
				if (requestId !== mediaRequestId) return;
				vaultConfigured = Boolean(status.configured);
				vaultUnlocked = Boolean(status.unlocked);
				if (filters.vault === 'vaulted' && vaultConfigured && !vaultUnlocked) {
					listRequestId = requestId;
					showVaultLock();
					return;
				}
				if (reset && isVault) {
					void loadTrashCount();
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
			vaultError = '';
			const result = await fetchMediaList(mediaParams(offset, pageSize, reset && jumpOffset === undefined));
			if (requestId !== mediaRequestId) return;
			const pageFiles = result.files || [];
			if (reset) {
				pageStart = offset;
				if (jumpOffset === undefined) showDateIndex(result);
			}
			if (reset) shownDate = date;
			mediaFiles = reset ? pageFiles : appendPage(mediaFiles, pageFiles);
			if (gallery || pageFiles.some((file) => file.author?.handle)) void loadPersonNames();
			mediaOffset = offset + pageFiles.length;
			gotFiles = pageFiles.length > 0;
			showCounts(result);
			smartCoverage = result.smart || null;
			outdoorsCoverage = result.outdoors || null;
			smartError = '';
			// Not waited for: they can take seconds, and no more files would load
			// until then (RC-209). Both move the grid when they show up above it.
			if (reset && jumpOffset === undefined) {
				if (!isFavorites && !isAlbum) void loadMediaTags().then(tick).then(syncViewport);
				if (isSearch) void loadScreenLabels().then(tick).then(syncViewport);
			}
			await tick();
			if (requestId !== mediaRequestId) return;
			syncViewport();
			if (jumpOffset !== undefined) window.scrollTo({ top: Math.max(0, scrollState.gridTop - 125 - barSpace) });
		} catch (error) {
			if (requestId !== mediaRequestId) return;
			if (filters.vault === 'vaulted' && error instanceof ApiError && error.status === 403 && error.message === 'vault locked') {
				listRequestId = requestId;
				showVaultLock();
				return;
			}
			if (isVault && vaultLocked && !(error instanceof ApiError && error.status === 401)) {
				vaultError = errorText(error) || 'Could not check Vault access.';
				return;
			}
			if (reset) {
				mediaFiles = [];
				mediaOffset = 0;
				mediaTotal = 0;
				typeCounts = {};
				vaultCounts = {};
			}
			vaultLocked = false;
			smartCoverage = null;
			outdoorsCoverage = null;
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
				// Not after an error or an empty page, which would only repeat it.
				if (gotFiles) void tick().then(() => recheckLoadMore?.());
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
		// A collection cannot hold the favorites filter, nor an album.
		if (isFavorites || isAlbum) return;
		const current = collectionRevision;
		try {
			/** @type {{collections?: SavedCollection[]}} */
			const result = await requestJson('/api/media/collections');
			if (current !== collectionRevision) return;
			savedCollections = result.collections || [];
			return true;
		} catch (error) {
			if (current !== collectionRevision) return;
			savedCollections = [];
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
			return false;
		}
	}

	async function loadCoverageSummary() {
		// The totals describe the whole library, not a search, the favorites or an album.
		if (isSearch || bothSides) return;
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
		const current = ++collectionRevision;
		collectionUnavailable = false;
		collectionLoadFailed = false;
		if (!collectionId) {
			await Promise.all([loadMedia(true), loadFavorites(), loadSavedCollections(), loadCoverageSummary()]);
			if (current === collectionRevision) urlSyncReady = true;
			return;
		}
		const [loaded] = await Promise.all([loadSavedCollections(), loadFavorites()]);
		if (current !== collectionRevision) return;
		if (loaded === false) {
			collectionLoadFailed = true;
			return;
		}
		const collection = savedCollections.find((item) => item.id === collectionId);
		if (!collection) {
			collectionUnavailable = true;
			return;
		}
		if (!albumBrowse) {
			// Older links opened an album on the Library or Vault route.
			void goto(`/albums/browse?collection=${encodeURIComponent(collection.id)}`, { replace: true });
			return;
		}
		selectedCollectionId = collection.id;
		applyUrlFilters(new URL(window.location.href));
		const vault = collection.filters?.vault;
		filters.vault = vault === 'vaulted' || vault === 'unvaulted' ? vault : '';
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
		saveBrowseState();
		resetMeasurements();
		if (filters.search.trim()) void loadMedia(true);
		document.getElementById('photo-search')?.focus();
	}

	/** @param {'tag' | 'coverage' | 'type' | 'date'} key @param {string} value */
	function changeFilter(key, value) {
		/** @type {Record<string, unknown>} */ (filters)[key] = value || null;
		if (key === 'date') filters = { ...filters, date: value, from: '', to: '' };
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
		resetMeasurements();
		saveBrowseState();
		void tick().then(syncViewport);
		if (key === 'sort' || (key === 'view' && pageStart > 0)) void loadMedia(true);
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
		saveBrowseState();
		void loadMedia(true);
	}

	// Adds someone to the people a file has to show, or takes them out again.
	/** @param {string} id */
	function togglePerson(id) {
		const value = filters.people.find((_, index) => chosenPeople[index]?.id === id) ?? id;
		changeSearch({ people: withUrls(filters.people, [value], !filters.people.includes(value)) });
	}

	/** @param {string} label */
	function pickLabel(label) {
		changeSearch({ label: filters.label === label ? null : label });
	}

	/** @param {string} key */
	function removeFilter(key) {
		if (key === 'search') clearTimeout(searchTimer);
		filters = resetPill(filters, key, pills);
		saveBrowseState();
		void loadMedia(true);
	}

	function clearFilters() {
		clearTimeout(searchTimer);
		for (const { key } of pills) filters = resetPill(filters, key, pills);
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
			minMb: filters.minMb,
			maxMb: filters.maxMb,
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
			await goto('/albums');
		} catch (error) {
			handleApiError(error);
		}
	}

	/** @param {string} id */
	function openCollection(id) {
		if (id) void goto(`/albums/browse?collection=${encodeURIComponent(id)}`);
	}

	/** @param {boolean} value */
	function setSelectMode(value) {
		selectMode = value;
		if (!value) clearSelection();
		// Read when selecting starts, so a sign-in or Vault unlock since load counts.
		else loadTelegramStatus();
		// The selection bar moves the grid.
		void tick().then(syncViewport);
	}

	function clearSelection() {
		selectedUrls = [];
		pickedFiles = {};
		pendingDays = [];
		selectionAnchor = '';
		selectionId++;
		drag = null;
		urlsForAlbum = null;
	}

	// A drag works from the selection it began with, so that has to follow too.
	/** @param {string[]} urls @param {boolean} add */
	function changeSelection(urls, add) {
		selectedUrls = withUrls(selectedUrls, urls, add);
		if (drag) drag.before = withUrls(drag.before, urls, add);
	}

	/** @param {string} url @param {boolean} range Select everything from the last file ticked to this one. */
	function toggleSelected(url, range) {
		// These cards are about to be replaced by the list that is loading.
		if (loading) return;
		const between = range ? urlsBetween(mediaFiles, selectionAnchor, url) : [];
		if (between.length) changeSelection(between, true);
		else changeSelection([url], !selectedSet.has(url));
		selectionAnchor = url;
	}

	/** @param {HeaderRow} row */
	const dayState = (row) => {
		const selected = selectedPerDay[row.day] || 0;
		return { all: selected >= row.count, some: selected > 0 && selected < row.count };
	};

	// Selects or clears a whole day. The day can run past the loaded pages, so
	// the rest of it is fetched first.
	/** @param {HeaderRow} row @param {HTMLInputElement} box */
	async function toggleDay(row, box) {
		const { day } = row;
		const id = selectionId;
		const inDay = (/** @type {LibraryFile} */ file) => localDay(dateOf(file)) === day;
		// The click changed the box itself, which must show the selection instead.
		const showState = async () => {
			await tick();
			// Fetching the day can have changed how many files it holds.
			const current = virtualRows.find((item) => item.key === row.key);
			const state = dayState(current?.type === 'header' ? current : row);
			box.checked = state.all;
			box.indeterminate = state.some;
		};
		if (loading || pendingDays.includes(day)) return showState();
		try {
			if (dayState(row).all) {
				changeSelection(selectedFiles.filter(inDay).map((file) => file.url), false);
				return;
			}
			let files = mediaFiles.filter(inDay);
			if (files.length < row.count) {
				pendingDays = [...pendingDays, day];
				files = await fetchDay(day);
				if (id !== selectionId) return;
				pickedFiles = { ...pickedFiles, ...Object.fromEntries(files.map((file) => [file.url, file])) };
				dayCounts = { ...dayCounts, [day]: files.length };
			}
			changeSelection(files.map((file) => file.url), true);
		} catch (error) {
			if (id !== selectionId) return;
			handleApiError(error);
			notify(`Could not select ${row.label}: ${/** @type {Error} */ (error).message}`, true);
		} finally {
			if (id === selectionId) pendingDays = pendingDays.filter((item) => item !== day);
			await showState();
		}
	}

	/** @param {string} day */
	async function fetchDay(day) {
		/** @type {LibraryFile[]} */
		let files = [];
		for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
			const params = mediaParams(offset, MAX_PAGE_SIZE, true);
			params.set('day', day);
			const page = await fetchMediaList(params);
			files = appendPage(files, page.files);
			if (!page.files.length || offset + page.files.length >= page.total) return files;
		}
	}

	// Dragging the mouse across cards selects from the first to the one under the
	// pointer, or clears them when the first was selected. Touch keeps scrolling.
	/** @param {HTMLElement} grid */
	function dragSelect(grid) {
		let dragged = false;
		/** @param {PointerEvent} event */
		const start = (event) => {
			dragged = false;
			if (!selectMode || loading || event.pointerType !== 'mouse' || event.button !== 0 || event.shiftKey) return;
			const from = /** @type {Element} */ (event.target).closest('.media-thumb-wrap') && cardUrl(event.target);
			if (from) drag = { from, add: !selectedSet.has(from), before: selectedUrls, moved: false, x: event.clientX, y: event.clientY };
		};
		/** @param {PointerEvent} event */
		const move = (event) => {
			if (!drag) return;
			// The button was let go outside the window.
			if (!(event.buttons & 1)) return end();
			drag.x = event.clientX;
			drag.y = event.clientY;
			dragTo();
		};
		const end = () => {
			dragged = Boolean(drag?.moved);
			drag = null;
		};
		// Letting go over the card a drag began on also clicks it.
		/** @param {MouseEvent} event */
		const click = (event) => {
			if (!dragged || !event.detail) return;
			dragged = false;
			event.preventDefault();
			event.stopPropagation();
		};
		// The browser would otherwise drag the picture itself.
		/** @param {DragEvent} event */
		const dragStart = (event) => {
			if (selectMode) event.preventDefault();
		};
		grid.addEventListener('pointerdown', start);
		grid.addEventListener('dragstart', dragStart);
		grid.addEventListener('click', click, true);
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', end);
		window.addEventListener('pointercancel', end);
		return {
			destroy() {
				drag = null;
				window.removeEventListener('pointermove', move);
				window.removeEventListener('pointerup', end);
				window.removeEventListener('pointercancel', end);
			}
		};
	}

	/** @param {EventTarget | null} target */
	const cardUrl = (target) =>
		/** @type {HTMLElement | null | undefined} */ (/** @type {Element | null} */ (target)?.closest('#media-grid .media-card'))?.dataset.url;

	function dragTo() {
		if (!drag) return;
		const url = cardUrl(document.elementFromPoint(drag.x, drag.y));
		if (!url || (url === drag.from && !drag.moved)) return;
		drag.moved = true;
		selectedUrls = withUrls(drag.before, urlsBetween(mediaFiles, drag.from, url), drag.add);
		selectionAnchor = url;
	}

	/** @param {string} url */
	async function toggleFavorite(url, refresh = true) {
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
			if (refresh && onlyFavorites) {
				if (!result.favorited) {
					mediaFiles = mediaFiles.filter((file) => file.url !== url);
					selectedUrls = selectedUrls.filter((item) => item !== url);
				}
				void refreshShown();
			}
			return true;
		} catch (error) {
			handleApiError(error);
			notify(`Favorite toggle failed: ${/** @type {Error} */ (error).message}`, true);
			return false;
		}
	}

	let starring = $state(false);
	async function bulkFavorite(remove = false) {
		const urls = selectedUrls.filter((url) => favoriteUrls.includes(url) === remove);
		if (starring) return;
		const id = selectionId;
		/** @type {string[]} */
		const failed = [];
		starring = true;
		for (let at = 0; at < urls.length; at += FAVORITES_AT_ONCE) {
			const group = urls.slice(at, at + FAVORITES_AT_ONCE);
			// Signed out: the rest would fail as well.
			const results = authRequired ? [] : await Promise.all(group.map((url) => toggleFavorite(url, false)));
			failed.push(...group.filter((_, index) => !results[index]));
		}
		starring = false;
		// Another filter or month was opened meanwhile, with its own selection.
		if (id === selectionId) {
			if (failed.length) selectedUrls = failed;
			else setSelectMode(false);
		}
		if (remove && onlyFavorites) await refreshShown();
		if (failed.length) notify(`${failed.length} file(s) could not be ${remove ? 'unstarred' : 'favorited'}${id === selectionId ? ' and remain selected' : ''}.`, true);
	}

	// The files to choose an album for, while that dialog is open.
	let urlsForAlbum = $state.raw(/** @type {string[] | null} */ (null));
	/** @param {string} message */
	function addedToAlbum(message) {
		// It closes with its selection, and the next one is not touched.
		if (urlsForAlbum) setSelectMode(false);
		notify(message);
	}

	let removingFromAlbum = $state(false);
	async function bulkRemoveFromAlbum() {
		const urls = [...selectedUrls];
		if (!window.confirm(`Take ${countFiles(urls.length)} out of this album? ${urls.length === 1 ? 'The file itself is' : 'The files themselves are'} not deleted.`)) return;
		removingFromAlbum = true;
		try {
			const { removed, error } = await removeFromAlbum(albumId, urls);
			setSelectMode(false);
			await refreshShown();
			notify(`Took ${countFiles(removed)} out of this album.${error ? ` ${errorText(error)}` : ''}`, Boolean(error));
		} catch (error) {
			handleApiError(error);
			notify(/** @type {Error} */ (error).message, true);
		} finally {
			removingFromAlbum = false;
		}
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

	const findFile = (/** @type {string} */ url) => mediaFiles.find((file) => file.url === url);
	async function bulkDelete() {
		const urls = [...selectedUrls];
		const known = Object.fromEntries(selectedFiles.map((file) => [file.url, file]));
		if (!urls.length || !window.confirm(`Delete ${urls.length} file${urls.length === 1 ? '' : 's'}? ${deleteWarning(urls.map((url) => known[url]))}`)) return;
		try {
			const { failed } = await deleteMediaBatch(urls);
			if (failed.length < urls.length) notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await Promise.all([loadCoverageSummary(), loadFavorites(), loadMedia(true)]);
			// Some may lie beyond the first page, which is all that is loaded now.
			selectedUrls = failed.filter((url) => known[url]);
			pickedFiles = known;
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
		if (!window.confirm(`Delete "${label}"? ${deleteWarning([findFile(url)])}`)) return false;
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
		filters = { ...filters, people: [], favoritesOnly: false, search: name, tag: null, label: null, place: null, coverage: null, type: null, minMb: null, maxMb: null, unwatched: false, minSec: null, maxSec: null, date: '' };
		saveBrowseState();
		if (urlSyncReady) syncUrl();
		return true;
	}

	// Library tag links (e.g. the command palette) carry ?tag=. Show everything with
	// that tag: a leftover search would silently narrow it. The tag then stays
	// in the URL as one of the mirrored filters (RC-84).
	/** @param {URL} url */
	function applyTagLink(url) {
		const tag = url.searchParams.get('tag');
		if (!tag) return false;
		clearTimeout(searchTimer);
		filters = { ...filters, search: '', tag };
		saveBrowseState();
		return true;
	}

	// Links and back/forward within the Library keep this component mounted,
	// so the mount-time check in onMount doesn't see the new URL.
	afterNavigate(({ from, to, type }) => {
		if (!from || !to || from.url.pathname !== to.url.pathname) return;
		// The filters are right, also when they have changed since: then the next
		// sync is due. Taking them from this URL would undo that change.
		if (type === 'goto' && to.url.href === syncingTo) return;
		// A failed lookup never enabled URL sync. Start the destination from its own filters.
		const params = to.url.searchParams;
		const collection = params.get('collection') || '';
		if (collectionUnavailable || collectionLoadFailed || collection !== requestedCollectionId) {
			clearTimeout(urlSyncTimer);
			urlSyncReady = false;
			requestedCollectionId = collection;
			selectedCollectionId = '';
			mediaRequestId++;
			mediaFiles = [];
			mediaTotal = 0;
			typeCounts = {};
			vaultCounts = {};
			// Whether these include the Vault's people depends on the album.
			personNamesPromise = undefined;
			roster = [];
			clearSelection();
			if (!collection && !applyReveal(to.url)) {
				filters.vault = isVault ? 'vaulted' : albumBrowse ? '' : filters.vault;
				applyUrlFilters(to.url);
			}
			void loadInitialData(collection);
			return;
		}
		if (applyReveal(to.url)) {
			void loadMedia(true);
			return;
		}
		const tagChanged = albumBrowse && !collection && params.get('tag') !== from.url.searchParams.get('tag');
		// A link to what is already showing.
		if (!tagChanged && urlFilterKey(filtersFromParams(params, urlFilters)) === urlFilterKey(filters)) return;
		if (albumBrowse || type === 'popstate') {
			applyUrlFilters(to.url);
		} else {
			// A plain /library link (the sidebar) keeps the current filters.
			if (isTagLink(params)) applyTagLink(to.url);
			else if (filterParamsPresent(params, urlFilters)) applyUrlFilters(to.url);
			else return;
		}
		resetMeasurements();
		void loadMedia(true);
	});

	// A pending URL write must not land after another page's navigation starts.
	beforeNavigate(({ from, to }) => {
		if (!to || !from || to.url.pathname !== from.url.pathname ||
			to.url.searchParams.get('collection') !== from.url.searchParams.get('collection') ||
			(albumBrowse && to.url.searchParams.get('tag') !== from.url.searchParams.get('tag'))) clearTimeout(urlSyncTimer);
	});

	// `startTime` opens a video at that moment, e.g. where a search's
	// on-screen text (RC-73) or matching scene (RC-163) was seen; only the
	// opened item carries it.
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
			broadcastVaultState('unlocked');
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
			broadcastVaultState('locked');
			window.dispatchEvent(new Event('rollcall-vault-locked'));
		} catch (error) {
			handleApiError(error);
			notify(`Could not lock the Vault: ${/** @type {Error} */ (error).message}`, true);
		}
	}

	function handleVaultLocked() {
		// Labels and covers may come from Vault files.
		screenLabels = [];
		if (albumBrowse) {
			tagRevision++;
			mediaTags = [];
			tagQuery = '';
			mediaTotal = 0;
			typeCounts = {};
			vaultCounts = {};
		}
		personNamesPromise = undefined;
		personPathsByName = {};
		roster = [];
		personQuery = '';
		if ((isSearch || bothSides) && filters.vault !== 'vaulted') {
			// Vault files may be among the results; the reload leaves them out.
			mediaFiles = [];
			void loadMedia(true);
			return;
		}
		if (filters.vault !== 'vaulted') {
			void loadMedia(true);
			return;
		}
		listRequestId = ++mediaRequestId;
		loading = false;
		loadingMore = false;
		showVaultLock();
	}

	function showVaultLock() {
		selectMode = false;
		clearSelection();
		vaultUnlocked = false;
		vaultLocked = true;
		screenLabels = [];
		mediaFiles = [];
		mediaOffset = 0;
		mediaTotal = 0;
		typeCounts = {};
		vaultCounts = {};
		vaultPeople = [];
		vaultPeopleError = '';
		trashCount = null;
	}

	onMount(() => {
		const url = new URL(window.location.href);
		requestedCollectionId = url.searchParams.get('collection') || '';
		const saved = restoreBrowseState();
		const sessionFilters = urlFilterKey(filters);
		// URL filters (RC-84) win over the session's; with none, the session's
		// filters stay and are written into the URL after the first load.
		const revealed = !requestedCollectionId && applyReveal(url);
		if (!requestedCollectionId && !revealed) {
			if (isTagLink(url.searchParams)) applyTagLink(url);
			else if (filterParamsPresent(url.searchParams, urlFilters)) applyUrlFilters(url);
		}
		// Scroll back only to the view that was left, e.g. after a reload.
		const sameView = !revealed && urlFilterKey(filters) === sessionFilters;
		const restoreScrollY = !requestedCollectionId && sameView && saved.activeTab === browseTab && Number.isFinite(saved.scrollY) ? saved.scrollY : 0;
		const onScroll = () => {
			if (scrollRaf) return;
			scrollRaf = requestAnimationFrame(() => {
				scrollRaf = 0;
				scrollState = { ...scrollState, y: window.scrollY || 0 };
				// Scrolling moves other cards under a pointer that is dragging.
				dragTo();
			});
		};
		const onResize = () => syncViewport();
		window.addEventListener('scroll', onScroll, { passive: true });
		window.addEventListener('resize', onResize);
		window.addEventListener('rollcall-vault-locked', handleVaultLocked);
		const mediaChanged = (/** @type {Event} */ event) => {
			if (isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) return;
			if (albumBrowse) personNamesPromise = undefined;
			void loadMedia(true);
			void loadCoverageSummary();
			void loadFavorites();
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		const videoFinished = () => {
			if (filters.unwatched && !vaultLocked) void refreshShown();
		};
		window.addEventListener('rollcall-video-finished', videoFinished);
		void initialize(restoreScrollY, requestedCollectionId);
		return () => {
			mediaRequestId++;
			collectionRevision++;
			clearTimeout(searchTimer);
			clearTimeout(urlSyncTimer);
			clearTimeout(toastTimer);
			if (scrollRaf) cancelAnimationFrame(scrollRaf);
			window.removeEventListener('scroll', onScroll);
			window.removeEventListener('resize', onResize);
			window.removeEventListener('rollcall-vault-locked', handleVaultLocked);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			window.removeEventListener('rollcall-video-finished', videoFinished);
			saveBrowseState();
		};
	});
</script>

<svelte:head>
	<title>{scopeName} · Rollcall</title>
	<meta name="description" content={isSearch ? 'Search your Rollcall photos and videos by text, type, size, length and date.' : isVault ? 'Browse your Rollcall Vault.' : isFavorites ? 'Browse your saved photos and videos in Rollcall.' : isAlbum ? 'Browse an album of photos and videos you picked.' : 'Browse photos and videos in your Rollcall media library.'} />
</svelte:head>

{#snippet vaultUnlock()}
	<section id="vault-locked-panel" class="vault-lock-panel" aria-labelledby="vault-lock-title">
		<div class="app-dialog-box vault-lock-box">
			<div class="app-dialog-header"><div><h2 id="vault-lock-title">Vault locked</h2><p>Enter the Vault password to view this collection.</p></div></div>
			<form id="vault-unlock-form" onsubmit={unlockVault}>
				<label for="vault-unlock-password">Vault password</label>
				<input id="vault-unlock-password" type="password" autocomplete="current-password" bind:value={vaultPassword} aria-invalid={Boolean(vaultError)} aria-describedby={vaultError ? 'vault-unlock-status' : undefined} required />
				{#if vaultError}<span id="vault-unlock-status" class="download-status" role="alert">{vaultError}</span>{/if}
				<div class="auth-dialog-actions"><button class="primary-action" type="submit" disabled={vaultSubmitting}>{vaultSubmitting ? 'Unlocking…' : 'Unlock'}</button><a class="vault-leave" href="/library">Back to library</a></div>
			</form>
		</div>
	</section>
{/snippet}

{#snippet mediaLoadError()}
	<p class="empty-state" role="alert">Could not load media: {pageError}</p>
	<div class="empty-state-actions"><button type="button" onclick={() => void loadMedia(true)}>Try again</button></div>
{/snippet}

{#snippet sortControl()}
				<label class="sr-only" for="media-sort">Sort library media</label>
				<select id="media-sort" aria-label="Sort library media" value={filters.sort} onchange={(event) => changeDisplay('sort', event.currentTarget.value)}>
					<option value="date-desc">Sort: newest first</option><option value="date-asc">Sort: oldest first</option><option value="added">Sort: recently added</option><option value="name">Sort: filename A–Z</option>
					{#if isFavorites}<option value="person">Sort: person A–Z</option>{/if}
					<option value="size-desc">Sort: largest first</option><option value="size-asc">Sort: smallest first</option>
					{#if isSearch}<option value="duration-desc">Sort: longest first</option><option value="duration-asc">Sort: shortest first</option>{/if}
				</select>
{/snippet}

{#snippet mediaCard(/** @type {LibraryFile} */ file, /** @type {Place | undefined} */ place = undefined)}
	<article class="media-card" class:selected={selectedSet.has(file.url)} data-url={file.url} title={layout === 'contact' ? byline(file) : undefined} style={place ? `left:${place.column * (columnWidth + gridGap)}px;top:${place.top}px;width:${columnWidth}px;height:${place.height}px` : undefined}>
		<div class="media-thumb-wrap">
			{#if selectMode}<input class="media-select-checkbox" type="checkbox" checked={selectedSet.has(file.url)} aria-label={`Select ${filename(file.url)}`} onclick={(event) => { toggleSelected(file.url, event.shiftKey); event.currentTarget.checked = selectedSet.has(file.url); }} />{/if}
			<div class="media-thumb" class:is-video={file.type === 'video'} role="button" tabindex="0" aria-label={selectMode ? `Select ${filename(file.url)}` : `Open ${file.type} ${filename(file.url)}`} onclick={(event) => selectMode ? toggleSelected(file.url, event.shiftKey) : void openMedia(file)} onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectMode ? toggleSelected(file.url, event.shiftKey) : void openMedia(file); } }}>
				<!-- A contact sheet has too many files for that many players. -->
				{#if file.type === 'video' && layout !== 'contact'}<video src={file.url} poster={cardPicture(file.url)} preload="metadata" muted playsinline use:previewVideo></video>
				{:else}<img src={cardPicture(file.url)} alt={filename(file.url)} loading="lazy" />{/if}
			</div>
			{#if gallery}
				{#if file.type === 'video'}
					<span class="duration">▶ {formatTimestamp(file.duration) || ''}</span>
					<span class="playhead"></span>
				{/if}
				{#if !selectMode && layout !== 'contact' && file.people?.length}
					<div class="faces">
						{#each file.people as face}
							{@const isChosen = chosenPeople.some((item) => item?.id === face.id)}
							<button type="button" aria-label={'Filter by ' + face.name} aria-pressed={isChosen} title={isChosen ? `Stop filtering by ${face.name}` : filters.people.length ? `Also show ${face.name}` : face.name} onclick={() => togglePerson(face.id)}>
								{#if face.faceUrl}<img src={face.faceUrl} alt="" loading="lazy" />{:else}{face.name.slice(0,1)}{/if}
							</button>
						{/each}
					</div>
				{/if}
			{/if}
			<PhotoSetBadge url={file.url} />
		</div>
		<div class="media-card-actions">
			<button class="fav-btn" type="button" aria-label={favoriteUrls.includes(file.url) ? 'Remove from favorites' : 'Add to favorites'} aria-pressed={favoriteUrls.includes(file.url)} onclick={() => void toggleFavorite(file.url)}>{favoriteUrls.includes(file.url) ? '★' : '☆'}</button>
		</div>
		{#if layout !== 'contact'}
			<div class="media-card-meta">
				{#if gallery && !showsSize}
					<button type="button" class="byline" onclick={() => openMedia(file)}>{byline(file)}</button>
				{:else}
				<span>{file.type === 'video' ? 'Video' : 'Photo'} · {formatDate(file.createdAt)}{#if showsSize && file.size !== undefined}{` · ${formatBytes(file.size)}`}{/if}{#if isSearch && file.duration}{` · ${formatTimestamp(file.duration)}`}{/if}</span>
				{/if}
				{#if file.textMatch}
					{@const at = file.type === 'video' ? formatTimestamp(file.textMatch.t) : null}
					<div class="media-text-match"><span class="media-text-match-snippet" title={`On screen: ${file.textMatch.snippet}`}>“{file.textMatch.snippet}”</span>{#if at}<button class="media-text-match-jump" type="button" aria-label={`Play ${filename(file.url)} from ${at}, where this text appears`} onclick={() => void openMedia(file, file.textMatch?.t)}>▶ {at}</button>{/if}</div>
				{/if}
				<!-- A smart search ranks by what is in the picture, so it never has a textMatch as well. -->
				{#if file.sceneMatch}
					{@const at = formatTimestamp(file.sceneMatch.t)}
					{#if at}<div class="media-text-match"><button class="media-text-match-jump" type="button" aria-label={`Play ${filename(file.url)} from ${at}, the scene that matches`} onclick={() => void openMedia(file, file.sceneMatch?.t)}>▶ {at}</button></div>{/if}
				{/if}
				{#if file.author || file.stats || file.description}
					<details class="person-card-details"><summary title="Details &amp; tags" aria-label="Details and tags">{gallery ? 'ⓘ' : 'Details & tags'}</summary>
						{#if file.author}<div class="media-author">{#if file.author.avatarUrl}<img class="media-author-avatar" src={file.author.avatarUrl} alt="" loading="lazy" />{/if}{#if file.author.handle}<a href={authorHref(file.author.handle)} target="_blank" rel="noopener noreferrer">{file.author.handle}</a>{:else}<span>{file.author.name}</span>{/if}</div>{/if}
						{#if file.stats}<div class="media-stats">{#if formatCount(file.stats.likes)}❤ {formatCount(file.stats.likes)} {/if}{#if formatCount(file.stats.comments)}💬 {formatCount(file.stats.comments)} {/if}{#if formatCount(file.stats.shares)}↻ {formatCount(file.stats.shares)} {/if}{#if formatCount(file.stats.plays)}▶ {formatCount(file.stats.plays)}{/if}</div>{/if}
						{#if file.description}<div class="media-description" title={file.description}>{plainCaption(file.description)}</div>{/if}
						{#if fileHashtags(file.description).length}<div class="media-tags">{#each fileHashtags(file.description) as tag (tag)}<button class="tag-chip" type="button" title={tag} onclick={(event) => { event.stopPropagation(); setTagFilter(tag); }}>{tag}</button>{/each}</div>{/if}
					</details>
				{/if}
			</div>
		{/if}
	</article>
{/snippet}

<main class="library-page" class:gallery class:square={layout === 'square'} class:masonry={layout === 'masonry'} class:contact={layout === 'contact'} style:--bar-space={`${barSpace}px`}>
	{#if auth.loading}
		<p class="empty-state" role="status">Connecting to Rollcall…</p>
	{:else if authRequired}
		<section class="auth-panel library-auth-panel" aria-labelledby="library-auth-title">
			<h1 id="library-auth-title">Sign in to {isSearch ? 'search your media' : `view your ${scopeName}`}</h1>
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
	{:else if collectionLoadFailed}
		<p class="empty-state" role="alert">Could not load smart albums.</p>
		<div class="empty-state-actions"><button type="button" onclick={() => loadInitialData(requestedCollectionId)}>Try again</button></div>
	{:else if collectionUnavailable}
		<p class="empty-state" role="alert">This smart album is unavailable.</p>
		<div class="empty-state-actions"><a href="/albums">Back to albums</a></div>
	{:else if isVault && vaultLocked}
		{@render vaultUnlock()}
	{:else if isVault && vaultConfigured === null}
		{#if pageError}
			{@render mediaLoadError()}
		{:else}
			<p class="empty-state" role="status">Checking Vault access…</p>
		{/if}
	{:else}
		<header class="workspace-heading" class:sr-only={gallery}>
			<span id="media-scope-label" class="sr-only">{isSearch ? 'Search · Library and Vault' : filters.vault === 'vaulted' ? 'Vault · Vaulted' : isFavorites ? 'Favorites · Library and Vault' : isAlbum || albumBrowse ? 'Album · Library and Vault' : 'Library · Unvaulted'}</span>
			<p>{isSearch ? 'Find photos and videos anywhere in Rollcall by text, type, size, length and date.' : filters.vault === 'vaulted' ? 'Media you have moved out of your main library.' : isFavorites ? 'Your saved photos and videos, together in one place.' : albumBrowse ? 'Library and unlocked Vault files.' : isAlbum ? 'Photos and videos you picked.' : 'Your photos and videos, organized around the people in them.'}</p>
		</header>
		{#if isAlbum}<FileAlbumHeader id={albumId} bind:name={albumName} />{/if}
		{#if namedAlbum}
			<p><a href="/albums">← Back to Albums</a></p>
			<header class="review-header">
				<h2>{namedAlbum}</h2>
				<a href={searchQuery ? `/search?${searchQuery}` : '/search'}>Open in Search</a>
			</header>
		{/if}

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
			{#if gallery}
				{@render sortControl()}
				<div class="density">
					{#each ['compact', 'standard', 'comfortable'] as size, index}
						{@const step = 24 / (4 - index)}
						{@const label = ['Compact grid', 'Standard grid', 'Large grid'][index]}
						<button type="button" title={label} aria-label={label} aria-pressed={filters.density === size} onclick={() => changeDisplay('density', size)}>
							<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
								{#each Array((4 - index) ** 2) as _, cell}
									<rect x={cell % (4 - index) * step} y={Math.floor(cell / (4 - index)) * step} width={step - 2} height={step - 2} rx="1" fill="currentColor" />
								{/each}
							</svg>
						</button>
					{/each}
				</div>
				<div class="layouts" role="group" aria-label="Layout">
					{#each LAYOUTS as { value, label, rects } (value)}
						<button type="button" title={label} aria-label={label} aria-pressed={layout === value} onclick={() => changeLayout(value)}>
							<svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true">
								{#each rects as [x, y, width, height]}<rect {x} {y} {width} {height} fill="none" stroke="currentColor" stroke-width="1.8" rx="1" />{/each}
							</svg>
						</button>
					{/each}
				</div>
			{/if}
			<div class="tab-toolbar-right">
				{#if filters.vault === 'vaulted' && vaultUnlocked}<button id="vault-lock-btn" type="button" onclick={lockVault}>Lock Vault</button>{/if}
				<button id="media-select-toggle" class:active={selectMode} class="select-toggle" type="button" aria-pressed={selectMode} onclick={() => setSelectMode(!selectMode)}>{selectMode ? 'Cancel' : 'Select'}</button>
			</div>
		</div>

		<div class="library-options">
			{#if gallery}
				<div id="media-type-filter" class="quick-types">
					{#each TYPE_OPTIONS as option}
						<button type="button" aria-pressed={!filters.favoritesOnly && filters.type === (option.value || null)} onclick={() => changeSearch({type: option.value || null, favoritesOnly: false})}>{option.label}</button>
					{/each}
					{#if !isFavorites}<button type="button" aria-pressed={filters.favoritesOnly} onclick={() => changeSearch({type: null, favoritesOnly: true})}>Favorites</button>{/if}
					<button type="button" aria-pressed={recentlyAdded} title="Newest in Rollcall first, whenever they were posted" onclick={() => changeDisplay('sort', recentlyAdded ? 'date-desc' : 'added')}>Recently added</button>
				</div>
			{/if}
			{#if !isSearch}<details class="control-panel" bind:open={filtersPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-0">Filters {#if activeFilters.length}<span>({activeFilters.length})</span>{/if}</summary>
			</details>{/if}
			<details class="control-panel" bind:open={displayPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-1">View</summary>
			</details>
			<!-- Collections cannot hold lengths and date ranges; a search is kept as a bookmark. -->
			{#if !isSearch && !isFavorites && !isAlbum}<details class="control-panel" bind:open={collectionsPanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-2">Collections</summary>
			</details>{/if}
			{#if isVault && !vaultLocked && vaultPeople.length}<details class="control-panel" bind:open={vaultPeoplePanelOpen} ontoggle={scheduleViewportSync}>
				<summary aria-controls="library-panel-3">People in Vault <span class="count-badge">{vaultPeople.length.toLocaleString()}</span></summary>
			</details>{/if}
			{#if isVault && !vaultLocked}
				<a class="vault-trash-link" href="/vault/trash" title="Deleted Vault files" aria-label={`Trash${trashCount ? ` (${trashCount})` : ''}`}>
					<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" /></svg>
					Trash
					{#if trashCount}<span class="count-badge">{trashCount.toLocaleString()}</span>{/if}
				</a>
			{/if}
			<div class="control-panel-content" id="library-panel-0" hidden={!filtersPanelOpen && !isSearch}>
				{#if !gallery}{@render sortControl()}{/if}
				<label class="sr-only" for="media-date-filter">Filter media by date</label>
				<select id="media-date-filter" aria-label="Filter media by date" value={filters.date} onchange={(event) => changeFilter('date', event.currentTarget.value)}>
					{#each DATE_OPTIONS as option (option.value)}<option value={option.value}>{option.label}</option>{/each}
				</select>
				{#if isSearch}<SearchFilters {filters} onchange={changeSearch} />{:else}<SizeFilter range={filters} onchange={changeSearch} />{/if}
				{#if !isSearch && !isFavorites}
					<LengthFilter range={filters} onchange={changeSearch} />
					<div class="tag-list-bar" role="group" aria-label="Watched">
						<span class="filter-group-label" aria-hidden="true">Watched</span>
						{#each [false, true] as unwatched}<button class="tag-chip" class:active={filters.unwatched === unwatched} type="button" aria-pressed={filters.unwatched === unwatched} onclick={() => changeSearch({ unwatched })}>{unwatched ? 'Unwatched videos' : 'All'}</button>{/each}
					</div>
				{/if}
				{#if gallery}
					<PersonPicker people={otherPeople} label="Filter by person" placeholder={filters.people.length ? 'Add another person…' : 'Filter by person…'} class="person-filter" bind:value={personQuery} onpick={(person) => { personQuery = ''; togglePerson(person.id); }} />
					<!-- Only worth offering when favorites come from more than one place. -->
					{#if isFavorites && (sources.length > 1 || filters.source)}
						<select aria-label="Filter by source" value={filters.source || ''} onchange={(event) => changeSearch({source: event.currentTarget.value || null})}>
							<option value="">All sources</option>
							{#each [...new Set([...sources, ...(filters.source ? [filters.source] : [])])] as source}<option value={source}>{source}</option>{/each}
						</select>
					{/if}
				{:else}
				<div id="media-type-filter" class="tag-list-bar" aria-label="Filter by media type">
					<span class="filter-group-label" aria-hidden="true">Type</span>
					{#each TYPE_OPTIONS as option (option.value)}<button class="tag-chip" class:active={filters.type === (option.value || null)} type="button" aria-pressed={filters.type === (option.value || null)} onclick={() => changeFilter('type', option.value)}>{option.label}</button>{/each}
				</div>
				{/if}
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
				{#if !gallery}
				<label class="sr-only" for="media-density">Library grid density</label>
				<select id="media-density" aria-label="Library grid density" value={filters.density} onchange={(event) => changeDisplay('density', event.currentTarget.value)}>
					<option value="compact">Density: compact</option><option value="standard">Density: standard</option><option value="comfortable">Density: comfortable</option>
				</select>
				{:else}
					<label class="sr-only" for="media-layout">Thumbnail layout</label>
					<select id="media-layout" value={layout} onchange={(event) => changeLayout(/** @type {Layout} */ (event.currentTarget.value))}>
						{#each LAYOUTS as { value, label } (value)}<option {value}>{label}</option>{/each}
					</select>
					{#if coverageSummary}<span id="coverage" class="coverage">{coverageSummary}</span>{/if}
				{/if}
			</div>
			<div class="control-panel-content" id="library-panel-2" hidden={!collectionsPanelOpen}>
				<label class="sr-only" for="saved-collection">Open a saved collection</label>
				<select id="saved-collection" aria-label="Open a saved collection" value={selectedCollectionId} onchange={(event) => openCollection(event.currentTarget.value)}>
					<option value="">Saved collections</option>
					{#each savedCollections as collection (collection.id)}<option value={collection.id}>{collection.name}</option>{/each}
				</select>
				{#if !namedAlbum && (filters.people.length || filters.favoritesOnly || filters.unwatched || filters.minSec !== null || filters.maxSec !== null)}<span>Clear person, favorite, length and unwatched filters to save a collection.</span>
				{:else if !namedAlbum && activeFilters.length}<button id="save-collection-btn" type="button" onclick={saveCollection}>Save these filters</button>{/if}
				{#if selectedCollectionId}<button id="delete-collection-btn" type="button" onclick={deleteCollection}>Delete collection</button>{/if}
			</div>
			{#if isVault && !vaultLocked && vaultPeople.length}
				<section class="control-panel-content" id="library-panel-3" aria-label="People in Vault" hidden={!vaultPeoplePanelOpen}>
					<ul class="vault-trash-list vault-people">
						{#each vaultPeople as person (person.id)}
							<li class="vault-trash-item">
								<a href={`/person/${encodeURIComponent(person.slug || person.id)}`}>{person.name || person.id}</a>
								<button type="button" disabled={vaultMoving} onclick={() => releasePerson(person)}>Move person to People</button>
							</li>
						{/each}
					</ul>
				</section>
			{/if}
		</div>

		<ActiveFilters id="library-active-filters" clearId="library-clear-filters" pills={activeFilters} onRemove={removeFilter} onClear={clearFilters} />
		{#if isVault && !vaultLocked && vaultPeopleError}<p role="alert">Could not load people in Vault. {vaultPeopleError}</p>{/if}
		{#if showDateIndicator}<div id="media-date-indicator" class="date-sticky-indicator" aria-hidden="true">{virtualWindow.month}</div>{/if}
		{#if !gallery && coverageSummary}<section class="toolbar"><span id="coverage" class="coverage">{coverageSummary}</span></section>{/if}
		{#if smartStatus}<p id="smart-search-status" class="coverage" role="status">{smartStatus}</p>{/if}
		{#if isSearch && filters.place && outdoorsCoverage}<p id="search-outdoors-note" class="coverage" role="status">{outdoorsNote(outdoorsCoverage)}</p>{/if}
		{#if isSearch && !filters.vault && vaultConfigured && !vaultUnlocked}<p id="search-vault-note" class="coverage" role="status">The Vault is locked, so its files are left out. Choose Vault to unlock it.</p>{/if}
		<p id="media-type-summary" class="vault-summary" aria-live="polite">{typeSummary}</p>

		{#if isSearch && !vaultLocked}<ScreenLabels labels={screenLabels} active={filters.label} onpick={pickLabel} onresize={() => void tick().then(syncViewport)} />{/if}

		{#if filters.tag}
			<div id="media-tag-filter" class="tag-filter-bar"><span>Filtering by {filters.tag}</span><button type="button" onclick={() => setTagFilter(filters.tag)}>Clear</button></div>
		{/if}
		<!-- Shown before anything is selected too, so the first tick does not move the cards. -->
		{#if selectMode && !vaultLocked}
			<div id="media-bulk-bar" class="bulk-bar" bind:offsetHeight={bulkBarHeight}>
				<span id="media-bulk-count" role="status">{selectedUrls.length.toLocaleString()} selected</span>
				{#if !selectedUrls.length}
				<span class="bulk-bar-hint">Click files or drag across them. Shift-click selects everything in between.{#if gallery && groupsByDay} Tick a date for its whole day.{/if}</span>
				{:else}
				<button id="media-bulk-favorite" type="button" disabled={starring} onclick={() => bulkFavorite()}>★ Favorite</button>
				{#if gallery && selectedUrls.some((url) => favoriteUrls.includes(url))}<button type="button" disabled={starring} onclick={() => bulkFavorite(true)}>Unstar</button>{/if}
				<button id="media-bulk-album" type="button" onclick={() => (urlsForAlbum = [...selectedUrls])}>Add to album</button>
				{#if isAlbum}<button id="media-bulk-album-remove" type="button" disabled={removingFromAlbum} onclick={bulkRemoveFromAlbum}>Take out of album</button>{/if}
				{#if selectedHasLibraryFiles}<button id="media-bulk-vault" type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(true)}>Add to Vault</button>{/if}
				{#if selectedFiles.some((file) => file.vaultId)}<button type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(false)}>Move to Library</button>{/if}
				{#if telegramReady}<button id="media-bulk-telegram" type="button" disabled={telegramSending} onclick={bulkSendToTelegram}>Send to Telegram</button>{/if}
				<button id="media-bulk-delete" type="button" class="danger" onclick={bulkDelete}>Delete</button>
				{/if}
			</div>
		{/if}

		{#if vaultLocked}
			{@render vaultUnlock()}
		{:else if loading && !mediaFiles.length}
			<section class="media-grid" aria-label={`Loading ${isSearch ? 'Library' : scopeName} media`} aria-busy="true">
				{#each Array.from({ length: 8 }) as _, index (index)}<div class="media-card skeleton-card" aria-hidden="true"><div class="skeleton-block skeleton-thumb"></div><div class="skeleton-block skeleton-line"></div></div>{/each}
			</section>
		{:else if pageError && !mediaFiles.length}
			{@render mediaLoadError()}
		{:else if !mediaFiles.length}
			<p id="media-empty-state" class="empty-state" role="status">{activeFilters.length ? 'No matching media. Clear filters or try another search.' : namedAlbum ? 'No media in this album.' : filters.vault === 'vaulted' ? 'Your Vault is empty. Select media in Library and choose Add to Vault.' : isFavorites ? 'No favorites yet — click the star on any media card.' : isAlbum ? 'Nothing to show here. Select files in the Library or Vault and choose Add to album. Files in the Vault show only while it is unlocked.' : 'Your library is empty. Use Add media to upload photos or videos.'}</p>
			{#if bothSides && !namedAlbum && !activeFilters.length}<div class="empty-state-actions"><a href="/library">Browse Library</a></div>{/if}
		{:else}
			{#if pageStart > 0}
				<button class="load-more" type="button" disabled={loading} onclick={() => void loadMedia(true, Math.max(0, pageStart - pageSize))}>Previous page</button>
			{/if}
			<div class:timeline={months.length > 1}>
			{#if months.length > 1}
				<nav class="month-rail" aria-label={`${scopeName} months`}>
					{#each months as {month, label, offset}}
						<button type="button" aria-label={month} aria-current={virtualWindow.month === month ? 'date' : undefined} disabled={loading} onclick={() => jumpToMonth(offset, month)}>{label}</button>
					{/each}
				</nav>
			{/if}
			<section
				id="media-grid"
				class="media-grid library-virtual-grid"
				class:selecting={selectMode}
				data-density={filters.density}
				aria-label={`${isSearch ? 'Library' : scopeName} media`}
				aria-busy={loading || loadingMore}
				style={`--library-gap:${gridGap}px`}
				use:observeGrid
				use:dragSelect
			>
				{#if virtualWindow.top > 0}<div class="media-grid-spacer" style={`height:${virtualWindow.top}px`} aria-hidden="true"></div>{/if}
				{#each visibleRows as row (row.key)}
					{#if row.type === 'header'}
						<div class="media-date-header library-virtual-item" use:measureRow={row.key}>
							{#if gallery}
								{#if selectMode}
									{@const { all, some } = dayState(row)}
									<input type="checkbox" checked={all} indeterminate={some} aria-busy={pendingDays.includes(row.day)} aria-label={`Select all of ${row.label}`} onclick={(event) => void toggleDay(row, event.currentTarget)} />
								{/if}
								<button type="button" aria-expanded={!collapsed.includes(row.key)} onclick={() => collapsed = collapsed.includes(row.key) ? collapsed.filter((key) => key !== row.key) : [...collapsed, row.key]}>
									<span aria-hidden="true">{collapsed.includes(row.key) ? '›' : '⌄'}</span> {row.label} <small>{row.count} {row.count === 1 ? 'item' : 'items'}</small>
								</button>
							{:else}{row.label}{/if}
						</div>
					{:else if row.type === 'masonry'}
						<div class="library-masonry library-virtual-item" style={`height:${row.height}px`}>
							{#each shownPlaces[row.key] as { file, place } (file.url)}
								{@render mediaCard(file, place)}
							{/each}
						</div>
					{:else}
						<div class="library-media-row library-virtual-item" style={rowStyle()} use:measureRow={row.key}>
							{#each row.files as file (file.url)}
								{@render mediaCard(file)}
							{/each}
						</div>
					{/if}
				{/each}
				{#if virtualWindow.bottom > 0}<div class="media-grid-spacer" style={`height:${virtualWindow.bottom}px`} aria-hidden="true"></div>{/if}
			</section>
			</div>
		{/if}
		{#if hasMore}<button id="media-load-more" class="load-more" type="button" disabled={loadingMore} use:observeLoadMore onclick={() => void loadMedia(false)}>{loadingMore ? 'Loading…' : 'Load more media'}</button>{/if}
	{/if}

	<button class="back-to-top" type="button" aria-label="Back to top" title="Back to top" hidden={!showBackToTop} onclick={() => void backToTop()}>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
	</button>
	{#if urlsForAlbum}<AddToAlbum urls={urlsForAlbum} onclose={() => (urlsForAlbum = null)} onadded={addedToAlbum} />{/if}
	{#if toastMessage}<div class="toast-container"><div class:toast-error={toastIsError} class="toast" role={toastIsError ? 'alert' : 'status'}><span>{toastMessage}</span><button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={() => (toastMessage = '')}>×</button></div></div>{/if}
</main>

<style>
	.gallery .library-primary-toolbar {
		position: sticky;
		top: var(--top-bar-height);
		z-index: 12;
		background: var(--bg);
		padding: 10px 0;
		gap: 8px;
		margin: 0;
	}
	.gallery .search-input { flex: 1 1 190px; min-width: 0; max-width: none; }
	.gallery .density, .layouts {
		display: flex;
		align-items: center;
		padding: 3px;
		gap: 2px;
		border-radius: 10px;
		background: var(--card-bg);
		border: 1px solid var(--border);
	}
	.density button, .layouts button, .quick-types button, .gallery .media-date-header button, .byline, .month-rail button {
		display: flex;
		align-items: center;
		background: transparent;
		color: var(--muted);
		border: none;
		padding: 8px;
		border-radius: 7px;
		font-size: 12px;
	}
	.layouts button { padding: 8px 6px; }
	:is(.density, .layouts) button:is(:hover,[aria-pressed=true]), .quick-types button:hover {
		color: var(--text);
		background: var(--border);
	}
	.gallery .library-options { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
	.gallery .library-options > .control-panel > summary { width: auto; font-size: 12px; }
	.gallery .library-options > .control-panel-content { flex-basis: 100%; }
	.quick-types { display: flex; gap: 3px; margin-right: auto; }
	.quick-types button { padding: 8px 12px; border-radius: 20px; }
	.quick-types button[aria-pressed=true] {
		background: color-mix(in srgb, var(--accent) 14%, transparent);
		color: color-mix(in srgb, var(--accent) 65%, var(--text));
	}
	.gallery .vault-summary { margin: 0 0 12px; }
	.gallery .bulk-bar { position: sticky; top: calc(var(--top-bar-height) + 62px); z-index: 11; background: var(--card-bg); border: 1px solid var(--border); }
	.timeline { display: grid; grid-template-columns: minmax(0,1fr) 61px; gap: 12px; }
	.timeline .library-virtual-grid { grid-area: 1 / 1; min-width: 0; }
	.month-rail { grid-area: 1 / 2; position: sticky; top: calc(125px + var(--bar-space)); align-self: start; /* Ends above the back-to-top button. */ max-height: calc(100dvh - 205px - var(--bar-space)); overflow-y: auto; scrollbar-width: thin; }
	.month-rail button { padding: 9px 0; font-size: 11px; gap: 5px; }
	.month-rail button::before { content: ''; height: 1px; width: 8px; background: currentColor; }
	.month-rail button:is(:hover,[aria-current]) { color: color-mix(in srgb,var(--accent) 65%,var(--text)); }
	.gallery .media-date-header { display: flex; align-items: center; gap: 10px; border: 0; padding: 0; }
	.media-date-header input { flex: none; width: 18px; height: 18px; margin: 0; cursor: pointer; accent-color: var(--accent); }
	.media-date-header input[aria-busy=true] { opacity: .5; cursor: progress; }
	.selecting { user-select: none; }
	#media-bulk-bar { box-sizing: border-box; min-height: 44px; }
	.gallery .media-date-header button { font-size: 16px; font-weight: 650; color: var(--text); gap: 9px; padding: 3px 0; }
	.gallery .media-date-header small { color: var(--muted); font-size: 12px; font-weight: 400; }
	.gallery .media-card { min-width: 0; border: 0; background: transparent; padding: 0; gap: 5px; }
	.gallery .media-thumb, .gallery .media-thumb :is(img,video) { border-radius: 12px; }
	.gallery:is(.square,.contact) .media-thumb :is(img,video) { aspect-ratio: 1; }
	.gallery .media-card-actions { right: 7px; top: 7px; }
	.gallery .fav-btn { width: 31px; height: 31px; font-size: 19px; }
	@media (hover:hover) and (pointer:fine) {
		.gallery .media-card:not(:hover,:focus-within) .fav-btn[aria-pressed=false] { opacity: 0; }
	}
	@media (prefers-reduced-motion:no-preference) {
		.gallery .media-thumb img { transition: transform .18s ease; }
		.gallery .media-thumb:is(:hover,:focus-visible) img { transform: scale(1.035); }
	}
	.faces, .duration { position: absolute; bottom: 9px; display: flex; align-items: center; }
	.faces { left: 9px; max-width: 55%; overflow: hidden; }
	.faces button {
		display: grid; place-items: center; flex: none;
		width: 28px; height: 28px; padding: 0; border: 1.5px solid white; border-radius: 50%;
		overflow: hidden; color: white; background: #35353b;
	}
	.faces button + button { margin-left: -7px; }
	.faces button:is(:hover,:focus-visible,[aria-pressed=true]) { z-index: 1; border-color: var(--accent); }
	.gallery .faces button img { width: 100%; aspect-ratio: 1; border-radius: 50%; }
	.duration { background: #101014cc; color: white; font-size: 11px; padding: 3px 6px; border-radius: 5px; right: 8px; pointer-events: none; }
	.playhead { position: absolute; left: 0; bottom: 0; background: var(--accent); height: 3px; pointer-events: none; }
	.gallery .media-card-meta { position: relative; min-height: 24px; color: var(--muted); font-size: 11px; }
	.byline { padding: 3px 24px 3px 1px; width: 100%; display: block; color: var(--text); text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.gallery .person-card-details summary { position: absolute; top: 0; right: 0; font-size: 15px; list-style: none; cursor: pointer; }
	.gallery .person-card-details[open] { padding: 6px; background: var(--card-bg); border-radius: 8px; }
	/* The heights of MASONRY_META and MASONRY_MATCH: a gap of 5px, then these. */
	.library-masonry { position: relative; }
	.library-masonry .media-card { position: absolute; display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); }
	.library-masonry :is(.media-thumb-wrap, .media-thumb) { height: 100%; min-height: 0; }
	.masonry .media-thumb { grid-template-rows: minmax(0, 1fr); }
	.masonry .media-thumb :is(img,video) { height: 100%; aspect-ratio: auto; }
	.masonry .media-card-meta { height: 24px; white-space: nowrap; }
	.masonry .media-card-meta:has(.media-text-match) { height: 44px; }
	.masonry .media-card-meta > span { display: block; overflow: hidden; text-overflow: ellipsis; line-height: 24px; padding-right: 24px; }
	.masonry .media-text-match { height: 20px; }
	/* Opens over the cards below it, which must not move. */
	.gallery.masonry .person-card-details[open] { position: absolute; z-index: 3; inset: 24px 0 auto; white-space: normal; box-shadow: 0 4px 14px #0006; }
	.gallery.masonry .person-card-details[open] summary { top: -24px; }
	.gallery.contact .media-card { gap: 0; }
	.gallery.contact .media-thumb, .gallery.contact .media-thumb img { border-radius: 3px; }
	.gallery.contact .is-video::before, .gallery.contact .is-video::after { display: none; }
	.gallery.contact .media-card-actions { top: 2px; right: 2px; }
	.gallery.contact .fav-btn { width: 22px; height: 22px; font-size: 14px; }
	.gallery.contact .media-select-checkbox { top: 3px; left: 3px; margin: 0; }
	.gallery.contact .duration { right: 3px; bottom: 3px; padding: 1px 4px; font-size: 9px; }
	.gallery.contact :global(.photo-set-badge) { display: none; }
	@media(max-width: 780px) {
		.gallery .library-primary-toolbar { position: static; }
		.gallery .bulk-bar { top: var(--top-bar-height); }
		.gallery .search-input { flex-basis: 0; }
		.quick-types { flex-basis: 100%; }
		.quick-types button { padding: 7px 9px; }
		.timeline { display: block; }
		.month-rail { display: flex; gap: 14px; overflow: auto; top: calc(var(--top-bar-height) + var(--bar-space)); background: var(--bg); z-index: 5; }
		.month-rail button { white-space: nowrap; }
		.gallery .media-date-header button { font-size: 13px; flex-wrap: wrap; }
		/* Search, Smart and Select keep the first row; the grid controls break onto the next. */
		.gallery .library-primary-toolbar { flex-wrap: wrap; row-gap: 5px; }
		.gallery .library-primary-toolbar::after { content: ''; flex-basis: 100%; order: 1; }
		.gallery .library-primary-toolbar :is(#media-sort, .density, .layouts) { order: 2; }
		.gallery .library-primary-toolbar :is(.density, .layouts) button { padding: 8px 5px; }
		.gallery .library-primary-toolbar #media-sort { flex: 1 1 90px; width: 0; min-width: 0; max-width: 42%; }
		.faces button:not(:first-child) { display: none; }
	}

	.vault-lock-panel { position: static; display: flex; justify-content: center; padding: 32px 0; }
	.vault-lock-panel .vault-lock-box { padding: 24px; border: 1px solid var(--border); border-radius: 12px; background: var(--card-bg); }
	.vault-people { width: 100%; margin: 0; }
	/* Matches the Filters, View and Collections buttons beside it. */
	.vault-trash-link {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 6px 12px;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--card-bg);
		color: var(--text);
		font-size: 12px;
		text-decoration: none;
	}
	.vault-trash-link:hover { border-color: var(--accent); }
	.count-badge { padding: 0 6px; border-radius: 999px; background: var(--border); font-size: 11px; }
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
