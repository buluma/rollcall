<script>
	import { SvelteSet } from 'svelte/reactivity';
	import { onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import MergePreviewDialog from '#lib/MergePreviewDialog.svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import { deleteWarning } from '#lib/delete-warning.js';
	import { hasSize, sizePreset, sortBySize } from '#lib/file-size.js';
	import { placeMasonry } from '#lib/masonry.js';
	import { cardPicture, formatBytes } from '#lib/media-format.js';
	import { SIZE_PRESETS } from '#lib/search-filters.js';
	import PhotoSetBadge from '#lib/PhotoSetBadge.svelte';
	import SeenTogether from '#lib/SeenTogether.svelte';
	import SplitSuggestions from '#lib/SplitSuggestions.svelte';
	import VaultBadge from '#lib/VaultBadge.svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import {
		ApiError,
		clearStoredToken,
		deleteMediaBatch,
		getAuthStatus,
		getStoredToken,
		isOwnMediaChange,
		moveVaultMedia,
		notifyMediaChanged,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';
	import { chatLabel, fetchTelegramChats, fetchTelegramStatus, telegramErrorText } from '#lib/telegram.js';

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} PersonFile */
	/** @typedef {{id: string, cropUrl: string, isCover?: boolean, pinned?: boolean}} PersonFace */
	/** @typedef {{tag: string, count: number}} TagCount */
	/**
	 * @typedef {object} PersonDetail
	 * @property {string} id
	 * @property {string} [name]
	 * @property {string} [slug]
	 * @property {string} [identityHandle]
	 * @property {number} count
	 * @property {number} [confidence]
	 * @property {number} total
	 * @property {boolean} [vaulted]
	 * @property {boolean} [favorite]
	 * @property {TagCount[]} [tags]
	 * @property {PersonFace[]} [faces]
	 * @property {PersonFile[]} files
	 */
	/** @typedef {{id: string, slug?: string | null, name?: string, faceUrl?: string | null, count?: number}} PersonName */
	/** @typedef {{key: string, files: PersonFile[]}} PostGroup */
	/**
	 * @typedef {object} TikTokProfile
	 * @property {string} [avatar]
	 * @property {string} [nickname]
	 * @property {string} [uniqueId]
	 * @property {boolean} [verified]
	 * @property {string} [signature]
	 * @property {number} [followerCount]
	 * @property {number} [followingCount]
	 * @property {number} [heartCount]
	 * @property {number} [videoCount]
	 */
	/** @typedef {{loading: boolean, configured: boolean, authenticated: boolean, required?: boolean, via: 'token' | 'session' | null}} AuthState */
	/** @typedef {Event & {currentTarget: HTMLInputElement}} InputEvent */
	// Parsed from sessionStorage; restoreBrowseState() validates every field it reads.
	/** @typedef {Record<string, any>} BrowseState */

	const PAGE_SIZE = 200;
	const TAG_COLLAPSE_LIMIT = 4;
	const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';
	// The masonry layout places every card itself, so it has to know its height.
	// The styles below use the same numbers; the columns are those of .media-grid.
	const MASONRY_COLUMNS = /** @type {Record<string, {minWidth: number, gap: number}>} */ ({
		compact: { minWidth: 150, gap: 10 },
		standard: { minWidth: 200, gap: 14 },
		comfortable: { minWidth: 260, gap: 18 }
	});
	const CARD_EDGES = 18;
	const CARD_TEXT = 32;
	const CARD_DETAILS = 22;
	const CARD_TOGGLE = 36;

	/** @type {{ data: import('./$types').PageData }} */
	let { data } = $props();
	// Tags this page's media-changed announcements; it reloads itself.
	const MEDIA_CHANGE_SOURCE = Symbol('person');
	/** @type {AuthState} */
	let auth = $state({ loading: true, configured: false, authenticated: false, via: null });
	let authRequired = $state(false);
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);
	let authReady = $state(false);
	// Cast the initial value so code before the first assignment is not narrowed to null.
	let person = $state(/** @type {PersonDetail | null} */ (null));
	/** @type {PersonName[]} */
	let personNames = $state([]);
	/** @type {string[]} */
	let favoriteUrls = $state([]);
	/** @type {SvelteSet<string>} */
	const selectedUrls = new SvelteSet();
	/** @type {string[]} */
	let pendingRejectIds = $state([]);
	// Blocks a second Enter/click from sending overlapping DELETEs for the same
	// faces while a batch is still in flight.
	let rejectInFlight = $state(false);
	/** @type {TikTokProfile | null} */
	let profile = $state(null);
	let loading = $state(true);
	// True while pages after the first are still arriving in the background.
	let loadingMore = $state(false);
	let pageError = $state('');
	let toastMessage = $state('');
	let toastIsError = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let toastTimer;
	let portraitVersion = $state('');
	let portraitStatus = $state('');
	let portraitRequest = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let portraitTimer;
	let loadRequestId = 0;
	/** @type {AbortController | undefined} */
	let loadAbort;
	let activeRouteId = $state('');
	let editingName = $state(false);
	let renameDraft = $state('');
	/** @type {string | null} */
	let tagFilter = $state(null);
	let tagsExpanded = $state(false);
	let facesExpanded = $state(false);
	let openFacesOnLoad = false;
	let focusedFaceIndex = $state(0);
	let selectMode = $state(false);
	let mediaSort = $state('date-desc');
	/** @type {string | null} */
	let typeFilter = $state(null);
	let sizeFilter = $state.raw(SIZE_PRESETS[0]);
	let mediaDensity = $state('standard');
	let mediaView = $state('grid');
	let groupPosts = $state(true);
	/** @type {string[]} */
	let expandedPosts = $state([]);
	let downloadStatus = $state('');
	let downloadOutcome = $state('');
	let favoriteBusy = $state(false);
	let vaultMoving = $state(false);
	let personVaultLocked = $state(false);
	let downloadingProfile = $state(false);
	/** @type {Record<string, string>} */
	let moveDrafts = $state({});
	let mergeDraft = $state('');
	/** @type {ReturnType<typeof MergePreviewDialog>} */
	let mergePreview;
	let backToTopVisible = $state(false);
	/** @type {IntersectionObserver | undefined} */
	let stickyObserver;

	const matchesFilters = (/** @type {PersonFile} */ file) => (!typeFilter || file.type === typeFilter) && hasSize(file, sizeFilter);
	const sortsBySize = $derived(mediaSort.startsWith('size-'));
	let visibleFiles = $derived.by(() => {
		const files = (person?.files || []).filter(matchesFilters);
		// A post counts with all its files, as it is one card in the grid.
		return sortsBySize ? sortBySize(files, mediaSort, groupPosts ? postKey : (file) => file.url) : files;
	});
	let selectedCount = $derived(selectedUrls.size);
	let selectedFiles = $derived((person?.files || []).filter((file) => selectedUrls.has(file.url)));
	let allVisibleSelected = $derived(
		visibleFiles.length > 0 && visibleFiles.every((file) => selectedUrls.has(file.url))
	);
	let currentHandle = $derived(
		person?.identityHandle || person?.files?.find((file) => file.author?.handle)?.author?.handle || ''
	);
	let orderedPeople = $derived.by(() => {
		let storedOrder = [];
		try {
			if (typeof sessionStorage !== 'undefined') {
				storedOrder = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}').personOrder || [];
			}
		} catch {
			storedOrder = [];
		}
		const byId = new Map(personNames.map((item) => [item.id, item]));
		return Array.isArray(storedOrder) && storedOrder.includes(person?.id ?? data.personId)
			? /** @type {PersonName[]} */ (storedOrder.map((/** @type {string} */ id) => byId.get(id)).filter(Boolean))
			: personNames;
	});
	let personIndex = $derived(orderedPeople.findIndex((item) => item.id === person?.id));
	let previousPerson = $derived(personIndex > 0 ? orderedPeople[personIndex - 1] : null);
	let nextPerson = $derived(
		personIndex >= 0 && personIndex < orderedPeople.length - 1 ? orderedPeople[personIndex + 1] : null
	);
	let galleryEntries = $derived.by(() => buildGalleryEntries(visibleFiles));
	let gridWidth = $state(0);
	let masonry = $derived.by(() => {
		if (mediaView !== 'masonry') return null;
		const { minWidth, gap } = MASONRY_COLUMNS[mediaDensity];
		const columns = Math.max(1, Math.floor((gridWidth + gap) / (minWidth + gap)));
		const width = (gridWidth - gap * (columns - 1)) / columns;
		const cards = galleryEntries.flatMap((entry) => entry.displayedFiles.map((file, index) => ({
			url: file.url,
			// Without a picture of its own a file shows its square thumbnail.
			height: Math.round(Math.max(0, width - CARD_EDGES) / (file.ratio || 1)) + CARD_EDGES + CARD_TEXT +
				(hasDetails(file) ? CARD_DETAILS : 0) + (entry.stacked && index === 0 ? CARD_TOGGLE : 0)
		})));
		const { places, height } = placeMasonry(cards.map((card) => card.height), columns, gap);
		const styles = Object.fromEntries(cards.map((card, index) => [
			card.url,
			`left:${places[index].column * (width + gap)}px;top:${places[index].top}px;width:${width}px;height:${card.height}px`
		]));
		return { styles, height };
	});
	let visibleTags = $derived.by(() => {
		const tags = person?.tags || [];
		if (tagsExpanded || tags.length <= TAG_COLLAPSE_LIMIT) return tags;
		const top = tags.slice(0, TAG_COLLAPSE_LIMIT);
		if (tagFilter && !top.some((item) => item.tag === tagFilter)) {
			const active = tags.find((item) => item.tag === tagFilter);
			if (active) return [...top, active];
		}
		return top;
	});
	let otherPeople = $derived(personNames.filter((item) => item.id !== person?.id));

	/**
	 * The first page loaded by ID before replacing the URL with the slug. The
	 * slug route reuses it, keyed by the real ID, instead of fetching again.
	 * @type {{segment: string, id: string, tag: string | null, sort: string, page: PersonDetail} | null}
	 */
	let canonicalHandoff = null;

	$effect(() => {
		const id = data.personId;
		if (!authReady || (!auth.authenticated && auth.configured) || !id || id === activeRouteId) return;
		activeRouteId = id;
		stopPortraitTracking();
		portraitVersion = '';
		if (canonicalHandoff?.segment !== id) canonicalHandoff = null;
		restoreBrowseState(canonicalHandoff?.id ?? id);
		person = null;
		profile = null;
		pageError = '';
		facesExpanded = false;
		openFacesOnLoad = window.location.hash === '#person-face-review';
		focusedFaceIndex = 0;
		pendingRejectIds = [];
		editingName = false;
		selectedUrls.clear();
		expandedPosts = [];
		void loadPerson(id);
	});

	onMount(() => {
		document.body.classList.add('person-page');
		const updateScroll = () => {
			backToTopVisible = window.scrollY > 400;
		};
		window.addEventListener('scroll', updateScroll, { passive: true });
		window.addEventListener('keydown', faceShortcuts);
		const pageUsed = () => { openFacesOnLoad = false; };
		for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) window.addEventListener(type, pageUsed, { passive: true });
		const mediaChanged = (/** @type {Event} */ event) => { if (authReady && !isOwnMediaChange(event, MEDIA_CHANGE_SOURCE)) void loadPerson(); };
		window.addEventListener('rollcall-media-changed', mediaChanged);
		const vaultLocked = () => {
			stopPortraitTracking();
			if (person?.vaulted) person = null;
			if (authReady) void loadPerson();
		};
		window.addEventListener('rollcall-vault-locked', vaultLocked);
		updateScroll();
		const sentinel = document.getElementById('sticky-sentinel');
		const stickyTop = document.getElementById('sticky-top');
		if (sentinel && stickyTop && typeof IntersectionObserver !== 'undefined') {
			stickyObserver = new IntersectionObserver(([entry]) => {
				stickyTop.classList.toggle('is-stuck', !entry.isIntersecting);
			});
			stickyObserver.observe(sentinel);
		}
		void initialize();
		return () => {
			document.body.classList.remove('person-page');
			window.removeEventListener('scroll', updateScroll);
			window.removeEventListener('keydown', faceShortcuts);
			for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) window.removeEventListener(type, pageUsed);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			window.removeEventListener('rollcall-vault-locked', vaultLocked);
			stickyObserver?.disconnect();
			stopPortraitTracking();
			clearTimeout(toastTimer);
		};
	});

	async function initialize() {
		try {
			const token = getStoredToken();
			if (token) setStoredToken(token);
			const status = await getAuthStatus();
			auth = { loading: false, ...status };
			authRequired = Boolean(status.configured && !status.authenticated);
			authReady = true;
		} catch (error) {
			auth = { loading: false, configured: false, authenticated: false, via: null };
			authError = /** @type {Error} */ (error).message || 'Could not connect to Rollcall.';
			authRequired = true;
			authReady = true;
		}
	}

	/** @param {string} id */
	function restoreBrowseState(id) {
		/** @type {BrowseState} */
		let state = {};
		try {
			state = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
		} catch {
			state = {};
		}
		const samePerson = state.personId === id || (Boolean(state.personSlug) && state.personSlug === id);
		tagFilter = samePerson && typeof state.personTagFilter === 'string' ? state.personTagFilter : null;
		mediaSort = ['date-desc', 'date-asc', 'name', 'size-desc', 'size-asc'].includes(state.personMediaSort)
			? state.personMediaSort
			: 'date-desc';
		typeFilter = ['image', 'video'].includes(state.personTypeFilter) ? state.personTypeFilter : null;
		sizeFilter = sizePreset(state.personSizeFilter);
		mediaDensity = ['compact', 'standard', 'comfortable'].includes(state.personMediaDensity)
			? state.personMediaDensity
			: 'standard';
		mediaView = ['timeline', 'grid', 'masonry'].includes(state.personMediaView) ? state.personMediaView : 'grid';
		groupPosts = state.personGroupPosts !== false;
	}

	function saveBrowseState() {
		let previous = {};
		try {
			previous = JSON.parse(sessionStorage.getItem(BROWSE_CONTEXT_KEY) || '{}');
		} catch {
			previous = {};
		}
		try {
			sessionStorage.setItem(
				BROWSE_CONTEXT_KEY,
				JSON.stringify({
					...previous,
					personId: person?.id,
					personSlug: person?.slug,
					personTagFilter: tagFilter,
					personMediaSort: mediaSort,
					personTypeFilter: typeFilter,
					personSizeFilter: sizeFilter.label,
					personMediaDensity: mediaDensity,
					personMediaView: mediaView,
					personGroupPosts: groupPosts
				})
			);
		} catch {
			// Session storage may be disabled; browsing still works for this visit.
		}
	}

	/** @param {string} [id] */
	async function loadPerson(id = person?.id ?? data.personId) {
		const requestId = ++loadRequestId;
		// A newly opened person renders its first page at once and appends the
		// rest. A refresh of the person already shown (after a delete, move or
		// filter change) keeps the current grid until every page is in, so the
		// grid does not shrink to one page and lose the scroll position.
		const progressive = person?.id !== id;
		// A newer load supersedes this one: stop its remaining page requests.
		loadAbort?.abort();
		const abort = new AbortController();
		loadAbort = abort;
		loading = true;
		loadingMore = false;
		pageError = '';
		personVaultLocked = false;
		profile = null;
		try {
			const query = new URLSearchParams({ by: 'path', sort: serverSort(), limit: String(PAGE_SIZE), offset: '0' });
			if (tagFilter) query.set('tag', tagFilter);
			const fetchPage = (/** @type {number} */ offset) => {
				query.set('offset', String(offset));
				return requestJson(`/api/media/persons/${encodeURIComponent(id)}?${query.toString()}`, {
					signal: abort.signal
				});
			};
			// Render the first page as soon as it arrives; later pages append below.
			const handoff = canonicalHandoff;
			canonicalHandoff = null;
			/** @type {PersonDetail} */
			let firstPage =
				handoff && handoff.segment === id && handoff.tag === tagFilter && handoff.sort === serverSort()
					? handoff.page
					: await fetchPage(0);
			if (requestId !== loadRequestId) return;
			if (!person && id !== firstPage.id) {
				// Restore the same saved tag when opening the profile by slug.
				const requestedTag = tagFilter;
				restoreBrowseState(firstPage.id);
				if (tagFilter !== requestedTag) {
					if (tagFilter) query.set('tag', tagFilter);
					else query.delete('tag');
					firstPage = await fetchPage(0);
					if (requestId !== loadRequestId) return;
				}
			}
			if (firstPage.slug) {
				const url = new URL(window.location.href);
				const canonical = `/person/${encodeURIComponent(firstPage.slug)}`;
				// Only rewrite the entry this load was for. A load that finishes
				// after back/forward navigation left the page would otherwise
				// replace that other entry (e.g. Review) with this profile.
				if (url.pathname === `/person/${encodeURIComponent(id)}` && url.pathname !== canonical) {
					// Replace the history entry with a navigation to the canonical route.
					url.pathname = canonical;
					canonicalHandoff = { segment: firstPage.slug, id: firstPage.id, tag: tagFilter, sort: serverSort(), page: firstPage };
					await goto(url, { replace: true, reset: false });
					return;
				}
			}
			/** @type {PersonFile[]} */
			const files = [...(firstPage.files || [])];
			let offset = files.length;
			let more = Boolean(files.length) && offset < firstPage.total;
			if (progressive) {
				person = { ...firstPage, files: [...files] };
				loadingMore = more;
				loading = false;
				authRequired = false;
			}
			const [favorites, names] = await Promise.all([
				requestJson('/api/media/favorites'),
				requestJson('/api/media/persons-names')
			]);
			if (requestId !== loadRequestId) return;
			favoriteUrls = favorites.favorites || [];
			personNames = names.persons || [];
			if (currentHandle) void loadProfile(currentHandle, requestId);
			while (more) {
				const page = await fetchPage(offset);
				if (requestId !== loadRequestId) return;
				/** @type {PersonFile[]} */
				const pageFiles = page.files || [];
				files.push(...pageFiles);
				if (progressive) /** @type {PersonDetail} */ (person).files.push(...pageFiles);
				offset += pageFiles.length;
				more = Boolean(pageFiles.length) && offset < page.total;
				loadingMore = progressive && more;
			}
			if (!progressive) {
				person = { ...firstPage, files };
				authRequired = false;
			}
			// Prune only once every page is in, so a selection on a later page survives.
			const loadedUrls = new Set(files.map((file) => file.url));
			for (const url of selectedUrls) if (!loadedUrls.has(url)) selectedUrls.delete(url);
		} catch (error) {
			if (requestId !== loadRequestId) return;
			if (error instanceof ApiError && error.status === 401) {
				authRequired = true;
				person = null;
			} else {
				if (error instanceof ApiError && error.status === 403) {
					person = null;
					personVaultLocked = true;
				}
				if (error instanceof ApiError && error.status === 404) person = null;
				pageError = /** @type {Error} */ (error).message || 'Could not load this person.';
				// A later page failed after the first rendered: keep what loaded and say so.
				if (person) notify(`Could not load all media: ${pageError}`, true);
			}
		} finally {
			if (requestId === loadRequestId) {
				loading = false;
				loadingMore = false;
			}
		}
	}

	/** @param {string} handle @param {number} requestId */
	async function loadProfile(handle, requestId) {
		const username = handle.replace(/^@/, '');
		try {
			const cached = JSON.parse(sessionStorage.getItem(`rollcall-tiktok-profile-${username}`) || 'null');
			if (cached && Date.now() - cached.savedAt < 60 * 60 * 1000) {
				if (requestId === loadRequestId) profile = cached.value;
				return;
			}
		} catch {
			// A missing or stale cache is a normal first visit.
		}
		try {
			const result = await requestJson(`/tiktok/profile-summary/${encodeURIComponent(username)}`);
			if (requestId !== loadRequestId) return;
			profile = result;
			try {
				sessionStorage.setItem(
					`rollcall-tiktok-profile-${username}`,
					JSON.stringify({ savedAt: Date.now(), value: result })
				);
			} catch {
				// Profile summary remains visible for this page load.
			}
		} catch {
			// Profile scraping is optional and must not block the gallery.
		}
	}

	// Auto-send to Telegram (RC-115). null hides the toggle: Telegram is not
	// configured, or the person is in the Vault, which is never auto-sent.
	let autoSend = $state(/** @type {boolean | null} */ (null));
	let autoSendConnected = $state(false);
	let autoSendBusy = $state(false);
	// The chat this person's posts go to (RC-118); '' is the configured default.
	let autoSendChat = $state('');
	let autoSendChatTitle = $state('');
	let telegramChats = $state(/** @type {import('#lib/telegram.js').TelegramChat[] | null} */ (null));
	let telegramDefault = $state('');
	let chatsLoading = $state(false);
	const autoSendKey = $derived(person && !person.vaulted ? person.id : '');
	$effect(() => {
		const id = autoSendKey;
		autoSend = null;
		if (!id) return;
		let live = true;
		(async () => {
			const status = await fetchTelegramStatus();
			if (!live || !status?.configured) return;
			try {
				/** @type {{enabled: boolean, vaulted: boolean, destination: string | null, destinationTitle: string | null}} */
				const setting = await requestJson(`/api/telegram/persons/${encodeURIComponent(id)}/auto-send`);
				if (!live || setting.vaulted) return;
				autoSend = setting.enabled;
				autoSendChat = setting.destination || '';
				autoSendChatTitle = setting.destinationTitle || '';
				telegramDefault = status.destination;
				autoSendConnected = status.account === 'connected';
			} catch {
				// The toggle stays hidden when the setting cannot be read.
			}
		})();
		return () => {
			live = false;
		};
	});

	async function toggleAutoSend() {
		const id = autoSendKey;
		if (!id || autoSend === null || autoSendBusy) return;
		autoSendBusy = true;
		try {
			/** @type {{enabled: boolean, destination: string | null, destinationTitle: string | null}} */
			const result = await requestJson(`/api/telegram/persons/${encodeURIComponent(id)}/auto-send`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ enabled: !autoSend })
			});
			if (id !== autoSendKey) return;
			autoSend = result.enabled;
			autoSendChat = result.destination || '';
			autoSendChatTitle = result.destinationTitle || '';
			notify(
				result.enabled
					? `New downloads from ${person?.name || id} will be sent to Telegram${autoSendConnected ? '' : ' once Telegram is connected in Maintenance'}.`
					: `Stopped sending ${person?.name || id}'s downloads to Telegram.`
			);
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
			else notify(telegramErrorText(error), true);
		} finally {
			autoSendBusy = false;
		}
	}

	// The chat list is read each time More actions opens; the server reuses it
	// for 5 minutes, so reopening is quick and new chats show up soon after.
	async function loadTelegramChats() {
		if (chatsLoading) return;
		chatsLoading = true;
		try {
			const result = await fetchTelegramChats();
			telegramChats = result.chats;
			telegramDefault = result.defaultDestination;
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
			else notify(telegramErrorText(error), true);
		} finally {
			chatsLoading = false;
		}
	}

	/** @param {string} chat */
	async function pickAutoSendChat(chat) {
		const id = autoSendKey;
		if (!id || autoSendBusy) return;
		const before = autoSendChat;
		autoSendChat = chat;
		autoSendBusy = true;
		try {
			/** @type {{destination: string | null, destinationTitle: string | null}} */
			const result = await requestJson(`/api/telegram/persons/${encodeURIComponent(id)}/auto-send/destination`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ destination: chat || null })
			});
			if (id !== autoSendKey) return;
			autoSendChat = result.destination || '';
			autoSendChatTitle = result.destinationTitle || '';
			notify(`New downloads from ${person?.name || id} will go to ${autoSendChatTitle || telegramDefault || 'the default chat'}.`);
		} catch (error) {
			if (id === autoSendKey) autoSendChat = before;
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
			else notify(telegramErrorText(error), true);
		} finally {
			autoSendBusy = false;
		}
	}

	/** @param {unknown} error */
	function handleApiError(error) {
		if (error instanceof ApiError && error.status === 401) authRequired = true;
		else notify(/** @type {Error} */ (error).message || 'Rollcall could not complete the request.', true);
	}

	/** @param {SubmitEvent} event */
	async function submitAuth(event) {
		event.preventDefault();
		authSubmitting = true;
		authError = '';
		try {
			if (auth.configured) await passwordLogin(authPassword);
			else {
				if (!authToken.trim()) throw new Error('Enter the API token.');
				setStoredToken(authToken.trim());
			}
			const status = await getAuthStatus();
			if (!status.authenticated) throw new Error('Sign-in was not accepted.');
			auth = { loading: false, ...status };
			authRequired = false;
			authReady = true;
			activeRouteId = '';
			authPassword = '';
			authToken = '';
		} catch (error) {
			authError = /** @type {Error} */ (error).message || 'Sign-in failed.';
			if (!auth.configured) clearStoredToken();
		} finally {
			authSubmitting = false;
		}
	}

	async function loadNames() {
		try {
			const result = await requestJson('/api/media/persons-names');
			personNames = result.persons || [];
		} catch (error) {
			handleApiError(error);
		}
	}

	/** @param {string} name */
	async function renamePerson(name) {
		const trimmed = name.trim();
		if (!trimmed || !person) return;
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: trimmed })
			});
			editingName = false;
			notify('Person renamed.');
			await loadPerson();
			await loadNames();
		} catch (error) {
			handleApiError(error);
		}
	}

	async function togglePersonFavorite() {
		if (!person || favoriteBusy) return;
		favoriteBusy = true;
		try {
			const result = await requestJson(`/api/media/persons/${encodeURIComponent(person.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ favorite: true })
			});
			person = { ...person, favorite: result.favorite };
		} catch (error) {
			handleApiError(error);
		} finally {
			favoriteBusy = false;
		}
	}

	// Opens the preview only for a person picked from the list; unmatched
	// text is cleared by the picker rather than guessing who was meant.
	/** @param {PersonName} target */
	function chooseMergeTarget(target) {
		if (person && target.id !== person.id) void mergePreview.open(person.id, target.id);
		else mergeDraft = '';
	}

	/** @returns {Promise<PersonName[]>} */
	async function loadMergeSuggestions() {
		/** @type {{suggestions?: PersonName[]}} */
		const result = await requestJson(`/api/media/persons/${encodeURIComponent(person?.id ?? data.personId)}/merge-suggestions`);
		return result.suggestions || [];
	}

	/** @param {{targetId: string}} outcome */
	async function mergeCompleted({ targetId }) {
		notify('People merged. Media files were not deleted.');
		const target = personNames.find((item) => item.id === targetId);
		await goto(`/person/${encodeURIComponent(target?.slug || targetId)}`);
	}

	async function downloadProfile() {
		if (!currentHandle) return;
		const username = currentHandle.replace(/^@/, '');
		downloadingProfile = true;
		downloadOutcome = '';
		downloadStatus = `Downloading @${username}'s profile…`;
		try {
			const result = await requestJson('/tiktok/download-profile', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username })
			});
			downloadOutcome = 'success';
			downloadStatus = `@${result.username}: downloaded ${result.downloaded}, skipped ${result.skipped} already saved${result.failed?.length ? `, ${result.failed.length} failed` : ''}.`;
		} catch (error) {
			downloadOutcome = 'error';
			downloadStatus = `Profile download failed: ${/** @type {Error} */ (error).message}`;
		} finally {
			downloadingProfile = false;
		}
	}

	/** @param {string | null} tag */
	function setTagFilter(tag) {
		tagFilter = tagFilter === tag ? null : tag;
		saveBrowseState();
		void loadPerson();
	}

	/** @param {string} value */
	function setTypeFilter(value) {
		typeFilter = value || null;
		filtersChanged();
	}

	/** @param {string} label */
	function setSizeFilter(label) {
		sizeFilter = sizePreset(label);
		filtersChanged();
	}

	function filtersChanged() {
		const visible = new Set((person?.files || []).filter(matchesFilters).map((file) => file.url));
		for (const url of selectedUrls) if (!visible.has(url)) selectedUrls.delete(url);
		saveBrowseState();
	}

	// The server sorts by date and name; sizes are sorted here.
	const serverSort = () => (mediaSort.startsWith('size-') ? 'date-desc' : mediaSort);

	/** @param {string} value */
	function setSort(value) {
		const loaded = serverSort();
		mediaSort = value;
		saveBrowseState();
		if (serverSort() !== loaded) void loadPerson();
	}

	/** @param {boolean} value */
	function setSelectMode(value) {
		selectMode = value;
		if (!value) selectedUrls.clear();
	}

	function toggleSelectAll() {
		toggleSelected(visibleFiles);
	}

	/** @param {PersonFile[]} files */
	function toggleSelected(files) {
		const urls = files.map((file) => file.url);
		const allSelected = urls.every((url) => selectedUrls.has(url));
		for (const url of urls) {
			if (allSelected) selectedUrls.delete(url);
			else selectedUrls.add(url);
		}
	}

	/** @param {string} url */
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
			return true;
		} catch (error) {
			handleApiError(error);
			return false;
		}
	}

	async function bulkFavorite() {
		const urls = [...selectedUrls].filter((url) => !favoriteUrls.includes(url));
		// toggleFavorite reports its own errors and resolves false on failure.
		const results = await Promise.all(urls.map((url) => toggleFavorite(url)));
		const failed = results.filter((ok) => !ok).length;
		setSelectMode(false);
		if (failed) notify(`${failed} file(s) could not be favorited.`, true);
	}

	/** @param {boolean} vaulted */
	async function moveVaultPerson(vaulted) {
		const { id, name } = /** @type {PersonDetail} */ (person);
		vaultMoving = true;
		try {
			const result = await requestJson(`/api/media/vault/persons/${encodeURIComponent(id)}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ vaulted })
			});
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			if (id === person?.id) {
				await loadPerson(id);
				notify(vaulted ? `Added ${name || id} and ${result.total} media file(s) to the Vault.` : `${name || id} returned to People.`);
			}
		} catch (error) {
			handleApiError(error);
		} finally {
			vaultMoving = false;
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
			await loadPerson();
			notify(`${add ? 'Added' : 'Returned'} ${total} file${total === 1 ? '' : 's'} to the ${add ? 'Vault' : 'Library'}${skipped ? ` (${skipped} skipped)` : ''}.${error ? ` ${/** @type {Error} */ (error).message}` : ''}`, Boolean(error));
		} catch (error) {
			handleApiError(error);
		} finally {
			vaultMoving = false;
		}
	}

	const fileOf = (/** @type {string} */ url) => person?.files?.find((file) => file.url === url);
	/** @param {string} url @param {PersonFile} [file] */
	async function deleteMedia(url, file = fileOf(url)) {
		const filename = decodeURIComponent(url.split('/').pop() || url);
		if (!window.confirm(`Delete ${filename}? ${deleteWarning([file])}`)) return false;
		try {
			await requestJson('/api/media/media', {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			});
			notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await loadPerson();
			return true;
		} catch (error) {
			handleApiError(error);
			return false;
		}
	}

	async function bulkDelete() {
		const urls = [...selectedUrls];
		if (!urls.length) return;
		// A collapsed stack selects every file in its post, including ones the user
		// never saw individually, so name the post count when it differs.
		const selectedPosts = new Set((person?.files || []).filter((file) => urls.includes(file.url)).map(postKey)).size;
		const scope = selectedPosts > 0 && selectedPosts < urls.length ? ` from ${selectedPosts} post${selectedPosts === 1 ? '' : 's'}` : '';
		if (!window.confirm(`Delete ${urls.length} selected file(s)${scope}? ${deleteWarning(urls.map(fileOf))}`)) return;
		try {
			// The batch is partial-success and reports per-file results, so failed
			// files stay selected instead of being reported as gone.
			const { failed: failedUrls } = await deleteMediaBatch(urls);
			selectedUrls.clear();
			for (const url of failedUrls) selectedUrls.add(url);
			if (selectedUrls.size < urls.length) notifyMediaChanged(MEDIA_CHANGE_SOURCE);
			await loadPerson();
			if (selectedUrls.size) notify(`${selectedUrls.size} file(s) could not be deleted and remain selected.`, true);
			else setSelectMode(false);
		} catch (error) {
			handleApiError(error);
		}
	}

	/** @param {PersonFile} file */
	function openMedia(file) {
		const index = visibleFiles.findIndex((item) => item.url === file.url);
		openFiles(visibleFiles, Math.max(index, 0));
	}

	/** @param {PersonFile[]} files @param {number} [index] */
	function openFiles(files, index = 0) {
		openViewer(files, index, {
			favorite: {
				isFavorite: (/** @type {string} */ url) => favoriteUrls.includes(url),
				onToggleFavorite: toggleFavorite
			},
			// The grid may not have the file, as it can be filtered or still loading.
			delete: { onDelete: (/** @type {string} */ url) => deleteMedia(url, files.find((file) => file.url === url)) }
		});
	}

	/** @param {string[]} urls */
	function groupDeleted(urls) {
		for (const url of urls) selectedUrls.delete(url);
		notifyMediaChanged(MEDIA_CHANGE_SOURCE);
		void loadPerson();
		void loadNames();
	}

	/** @param {string} key */
	function togglePost(key) {
		expandedPosts = expandedPosts.includes(key)
			? expandedPosts.filter((item) => item !== key)
			: [...expandedPosts, key];
	}

	/** @param {string} id */
	function toggleFaceSelection(id) { pendingRejectIds = pendingRejectIds.includes(id) ? pendingRejectIds.filter((item) => item !== id) : [...pendingRejectIds, id]; }
	// Links from Review open the faces with the page. Files still loading above
	// them push them down, so they are shown again until all files are there or
	// someone starts using the page.
	$effect(() => {
		const filesShown = person?.files?.length;
		const complete = !loading && !loadingMore;
		if (!person || filesShown === undefined || !openFacesOnLoad) return;
		if (complete) openFacesOnLoad = false;
		facesExpanded = true;
		void focusFace(0, 'section');
	});
	function toggleFaceReview() {
		facesExpanded = !facesExpanded;
		if (facesExpanded) void focusFace(0);
	}
	/** @param {number} index @param {'card' | 'section'} [show] */
	async function focusFace(index, show = 'card') {
		focusedFaceIndex = index;
		await tick();
		const card = /** @type {HTMLElement | undefined} */ (document.querySelectorAll('.face-review-card')[index]);
		card?.focus({ preventScroll: true });
		if (show === 'section') document.getElementById('person-face-review')?.scrollIntoView({ block: 'start' });
		else card?.scrollIntoView({ block: 'nearest' });
	}
	/** @param {KeyboardEvent} event */
	function faceShortcuts(event) {
		const target = event.target;
		if (!(target instanceof Element && target.closest('#person-face-review')) || !facesExpanded || !person?.faces?.length || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) || document.querySelector('dialog[open], .lightbox:not([hidden])')) return;
		const faces = person.faces; const index = Math.min(focusedFaceIndex, faces.length - 1);
		if (['j', 'k', 'ArrowRight', 'ArrowLeft'].includes(event.key)) { event.preventDefault(); void focusFace((index + (event.key === 'j' || event.key === 'ArrowRight' ? 1 : -1) + faces.length) % faces.length); }
		else if (event.key === 'x') { event.preventDefault(); toggleFaceSelection(faces[index].id); }
		else if (event.key === 'm') { const input = /** @type {HTMLElement | null | undefined} */ (document.querySelectorAll('.face-review-card')[index]?.querySelector('.face-move-input')); if (input) { event.preventDefault(); input.focus(); } }
		else if (event.key === 'Escape' && pendingRejectIds.length) { event.preventDefault(); pendingRejectIds = []; }
		else if (event.key === 'Enter' && pendingRejectIds.length && !(target instanceof HTMLElement && target.closest('.face-review-actions, button, a'))) { event.preventDefault(); void rejectFaces(); }
	}

	async function rejectFaces() {
		if (rejectInFlight || !pendingRejectIds.length) return;
		const ids = [...pendingRejectIds];
		const plural = ids.length === 1 ? '' : 's';
		if (!window.confirm(`Remove ${ids.length} face detection${plural}? This cannot be undone (they won't come back on a rescan).`)) return;
		rejectInFlight = true;
		try {
			// allSettled: one failed DELETE must not stop the rest from being removed.
			const results = await Promise.allSettled(
				ids.map((id) => requestJson(`/api/media/faces/${encodeURIComponent(id)}`, { method: 'DELETE' }))
			);
			const failed = ids.filter((_, index) => results[index].status === 'rejected');
			// Failed faces stay marked for a retry, alongside any marked meanwhile.
			pendingRejectIds = [...failed, ...pendingRejectIds.filter((id) => !ids.includes(id))];
			if (failed.length < ids.length) await loadPerson();
			if (failed.length) {
				notify(`Could not remove ${failed.length} face detection${failed.length === 1 ? '' : 's'} — still marked for removal, try again.`, true);
			}
		} finally {
			rejectInFlight = false;
		}
	}

	/** @param {PersonFace} face */
	async function rejectFace(face) {
		if (!window.confirm("Remove this face detection? This cannot be undone (it won't come back on a rescan).")) return;
		try {
			await requestJson(`/api/media/faces/${encodeURIComponent(face.id)}`, { method: 'DELETE' });
			pendingRejectIds = pendingRejectIds.filter((id) => id !== face.id);
			await loadPerson();
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) handleApiError(error);
			else notify(`Could not remove face: ${/** @type {Error} */ (error).message}`, true);
		}
	}

	/** @param {PersonFace} face @param {string} targetId */
	async function moveFace(face, targetId) {
		try {
			await requestJson(`/api/media/faces/${encodeURIComponent(face.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ personId: targetId })
			});
			notify('Face moved.');
			await loadPerson();
			await loadNames();
		} catch (error) {
			handleApiError(error);
		}
	}

	/** @param {PersonFace} face @param {Record<string, unknown>} body @param {string} message */
	async function updateFace(face, body, message) {
		try {
			await requestJson(`/api/media/faces/${encodeURIComponent(face.id)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			notify(message);
			await loadPerson();
		} catch (error) {
			handleApiError(error);
		}
	}

	function stopPortraitTracking() {
		portraitRequest++;
		clearTimeout(portraitTimer);
		portraitStatus = '';
	}

	async function regeneratePortrait() {
		if (!person || portraitStatus) return;
		const personId = person.id;
		const request = ++portraitRequest;
		portraitStatus = 'Regenerating…';

		/** @param {string} [jobId] */
		async function update(jobId) {
			try {
				/** @type {{jobId: string, running: boolean, state: string, updated: number, pinned: number, skipped: number}} */
				const job = await requestJson(jobId ? '/api/media/portraits' : '/api/media/portraits/start', jobId ? {} : {
					method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId })
				});
				if (request !== portraitRequest) return;
				if (jobId && job.jobId !== jobId) {
					notify('Another refresh started. Check the portrait in People.');
				} else if (job.running) {
					portraitStatus = job.state === 'waiting' ? 'Waiting for indexing…' : 'Regenerating…';
					portraitTimer = setTimeout(() => void update(job.jobId), 1000);
					return;
				} else if (job.updated) {
					portraitVersion = job.jobId;
					notify('Portrait regenerated.');
				} else if (job.pinned) notify('Pinned cover kept. Switch to automatic in Review faces first.');
				else if (job.state === 'cancelled') notify('Portrait refresh cancelled.');
				else if (job.skipped) notify('Portrait unchanged. No eligible faces or the person changed.');
				else notify('Could not regenerate portrait. Check the original media.', true);
			} catch (error) {
				if (request !== portraitRequest) return;
				handleApiError(error);
			}
			portraitStatus = '';
		}
		await update();
	}

	/** @param {string} message */
	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 4000);
	}

	/** @param {PersonFile[]} files */
	function buildGalleryEntries(files) {
		/** @type {PostGroup[]} */
		const groups = [];
		if (groupPosts) {
			/** @type {Map<string, PersonFile[]>} */
			const byKey = new Map();
			for (const file of files) {
				const key = postKey(file);
				if (!byKey.has(key)) byKey.set(key, []);
				/** @type {PersonFile[]} */ (byKey.get(key)).push(file);
			}
			for (const [key, items] of byKey) groups.push({ key, files: items });
		} else {
			// By url: files of one post must not share a key in the list.
			for (const file of files) groups.push({ key: file.url, files: [file] });
		}
		/** @type {string | null} */
		let previousMonth = null;
		return groups.map((group) => {
			const stacked = groupPosts && group.files.length > 1;
			const expanded = expandedPosts.includes(group.key);
			const month = mediaView === 'timeline' && mediaSort.startsWith('date-') ? timelineMonth(group.files[0]?.createdAt) : null;
			const showMonth = month && month !== previousMonth ? month : null;
			if (month) previousMonth = month;
			return {
				...group,
				stacked,
				showMonth,
				displayedFiles: stacked && !expanded ? group.files.slice(0, 1) : group.files,
				expanded
			};
		});
	}

	/** @param {PersonFile} file */
	const hasDetails = (file) => Boolean(file.description || file.author || file.stats);

	/** @param {PersonFile} file */
	function postKey(file) {
		try {
			// A missing sourceUrl throws here and falls through to the file's own group.
			const source = new URL(/** @type {string} */ (file.sourceUrl));
			if (!['http:', 'https:'].includes(source.protocol)) return file.url;
			const host = source.hostname.toLowerCase();
			if (host !== 'tiktok.com' && !host.endsWith('.tiktok.com')) return file.url;
			const match = /^\/@[^/]+\/(?:video|photo)\/(\d+)\/?$/.exec(source.pathname);
			if (match) return `tiktok:${match[1]}`;
			if (['vm.tiktok.com', 'vt.tiktok.com'].includes(host) && /^\/[^/]+\/?$/.test(source.pathname)) {
				return `tiktok-short:${host}${source.pathname.replace(/\/$/, '')}`;
			}
		} catch {
			// Missing provenance means this file has its own post group.
		}
		return file.url;
	}

	/** @param {unknown} createdAt */
	function timelineMonth(createdAt) {
		const timestamp = Number(createdAt);
		if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
		return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(new Date(timestamp * 1000));
	}

	/** @param {string} url */
	function filename(url) {
		try {
			return decodeURIComponent(url.split('/').pop() || url);
		} catch {
			return url.split('/').pop() || url;
		}
	}

	/** @param {unknown} value */
	function readableDate(value) {
		const timestamp = Number(value);
		if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Undated';
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(timestamp * 1000));
	}

	/** @param {unknown} value */
	function formatCount(value) {
		if (typeof value !== 'number' || !Number.isFinite(value)) return null;
		if (value < 1000) return String(value);
		if (value < 1000000) return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}K`;
		return `${(value / 1000000).toFixed(value < 10000000 ? 1 : 0)}M`;
	}

	function hashtags(description = '') {
		return [...new Set(description.match(/#[\p{L}\p{N}_]+/gu) || [])];
	}
</script>

<svelte:head>
	<title>{person ? `${person.name || person.id} — Rollcall` : 'Person — Rollcall'}</title>
	<meta name="description" content="View a person's media in Rollcall." />
</svelte:head>

<div class="person-page-view">
	<div id="sticky-sentinel" aria-hidden="true"></div>
	<div class="sticky-top" id="sticky-top">
		<header class="person-detail-header">
			<div class="back-row">
				<a href={person?.vaulted || personVaultLocked ? '/vault' : '/?restore=1'} class="back-link">&larr; {person?.vaulted || personVaultLocked ? 'Vault' : 'All people'}</a>
				<span class="person-nav-btns">
					{#if previousPerson}
						<a href={`/person/${encodeURIComponent(previousPerson.slug || previousPerson.id)}`} aria-label="Previous person" title="Previous person">&#8249;</a>
					{:else if orderedPeople.length > 1}
						<button type="button" disabled aria-label="No previous person">&#8249;</button>
					{/if}
					{#if nextPerson}
						<a href={`/person/${encodeURIComponent(nextPerson.slug || nextPerson.id)}`} aria-label="Next person" title="Next person">&#8250;</a>
					{:else if orderedPeople.length > 1}
						<button type="button" disabled aria-label="No next person">&#8250;</button>
					{/if}
				</span>
			</div>
			{#if auth.loading}
				<p class="status-bar" role="status">Connecting to Rollcall…</p>
			{:else if authRequired || (auth.configured && !auth.authenticated)}
				<h1>Sign in to view this person</h1>
			{:else if person}
				<div class="title-row">
					{#if currentHandle}
						<h1 id="person-title"><a href={`https://www.tiktok.com/${currentHandle.startsWith('@') ? currentHandle : `@${currentHandle}`}`} target="_blank" rel="noopener noreferrer">{person.name || person.id}</a></h1>
					{:else}
						<h1 id="person-title">{person.name || person.id}</h1>
					{/if}
					<button class="rename-btn" type="button" title="Rename this person" aria-label="Rename this person" onclick={() => { renameDraft = /** @type {PersonDetail} */ (person).name || ''; editingName = !editingName; }}>&#9998;</button>
					<span class="title-sep" aria-hidden="true">&middot;</span>
					<span class="status-bar person-meta">
						{person.count} detected face{person.count === 1 ? '' : 's'}{typeof person.confidence === 'number' && person.count > 1 ? ` · ${Math.round(person.confidence * 100)}% look alike` : ''} · {person.total} media file{person.total === 1 ? '' : 's'}{tagFilter ? ` matching ${tagFilter}` : ''}
					</span>
					<div class="person-header-actions">
						<button type="button" class="autoname-btn" aria-label="Hide page" title="Hide page (`)" onclick={() => window.dispatchEvent(new Event('rollcall-hide'))}>Hide</button>
						{#if person.faces?.length}
							<button type="button" class="autoname-btn" aria-expanded={facesExpanded} aria-controls="person-face-review" onclick={toggleFaceReview}>Review faces ({person.faces.length})</button>
						{/if}
						<details class="person-actions-menu" ontoggle={(event) => { if (event.currentTarget.open && autoSend && autoSendConnected) void loadTelegramChats(); }}>
							<summary>More actions</summary>
							<div class="control-panel-content">
								{#if person.faces?.length}
									{#if person.faces.some((face) => face.isCover)}
										<span>Switch to automatic in Review faces to regenerate the portrait.</span>
									{:else}
										<button class="autoname-btn" type="button" disabled={!!portraitStatus} onclick={regeneratePortrait}>{portraitStatus || 'Regenerate portrait'}</button>
									{/if}
								{/if}
								<button class="autoname-btn" type="button" disabled={vaultMoving} onclick={() => moveVaultPerson(!(/** @type {PersonDetail} */ (person).vaulted))}>{person.vaulted ? 'Move person to People' : 'Add person and media to Vault'}</button>
								{#if currentHandle && currentHandle !== person.name}
									<button class="autoname-btn" type="button" onclick={() => renamePerson(currentHandle)}>Use {currentHandle.startsWith('@') ? currentHandle : `@${currentHandle}`}</button>
								{/if}
								{#if currentHandle}
									<button class="autoname-btn" type="button" disabled={downloadingProfile} onclick={downloadProfile}>Download profile media</button>
								{/if}
								<label>Merge into another person
									<PersonPicker people={otherPeople} loadSuggestions={loadMergeSuggestions} label="Merge this person into another person" placeholder="Choose person…" title={otherPeople.length ? 'Merge this person into another person' : 'No other people to merge into yet'} bind:value={mergeDraft} onpick={chooseMergeTarget} disabled={!otherPeople.length} />
								</label>
								{#if autoSend && autoSendConnected}
									<div class="auto-send-chat-field">
										<label for="person-auto-send-chat">Send auto-sent downloads to</label>
										<select id="person-auto-send-chat" title="Where this person's new downloads go" disabled={autoSendBusy} value={autoSendChat} onchange={(event) => pickAutoSendChat(event.currentTarget.value)}>
											<option value="">Default ({telegramDefault || 'Saved Messages'})</option>
											{#if autoSendChat && !telegramChats?.some((chat) => chat.id === autoSendChat)}
												<option value={autoSendChat}>{autoSendChatTitle || autoSendChat}</option>
											{/if}
											{#each telegramChats || [] as chat (chat.id)}
												<option value={chat.id}>{chatLabel(chat)}</option>
											{/each}
											{#if chatsLoading}<option disabled>Loading chats…</option>{/if}
										</select>
									</div>
								{/if}
							</div>
						</details>
						<button class="autoname-btn favorite-btn" type="button" aria-pressed={Boolean(person.favorite)} disabled={favoriteBusy} onclick={togglePersonFavorite}>{person.favorite ? '★ Favorited' : '☆ Favorite'}</button>
						{#if autoSend !== null}
							<button id="person-auto-send" class="autoname-btn" type="button" aria-pressed={autoSend} disabled={autoSendBusy} title={autoSend ? `New downloads from this person go to ${autoSendChatTitle || telegramDefault || 'Telegram'} automatically (change the chat under More actions). Click to stop.` : 'Send new downloads from this person to Telegram automatically. Files already here are not sent.'} onclick={toggleAutoSend}>{autoSend ? '✈ Auto-send on' : '✈ Auto-send'}</button>
						{/if}
						<button class="select-toggle" type="button" aria-pressed={selectMode} class:active={selectMode} onclick={() => setSelectMode(!selectMode)}>{selectMode ? 'Cancel' : 'Select'}</button>
					</div>
				</div>
				{#if downloadStatus}<p class="download-status" class:success={downloadOutcome === 'success'} class:error={downloadOutcome === 'error'} role="status">{downloadStatus}</p>{/if}
				{#if editingName}
					<form class="title-row person-rename-row" onsubmit={(event) => { event.preventDefault(); void renamePerson(renameDraft); }}>
						<input type="text" aria-label="Rename this person" bind:value={renameDraft} />
						<button type="submit">Save</button>
						<button type="button" onclick={() => (editingName = false)}>Cancel</button>
					</form>
				{/if}
			{:else}
				<h1>{pageError ? 'Could not load person' : 'Loading person…'}</h1>
			{/if}
		</header>
	</div>

	<main>
		{#if authRequired || (auth.configured && !auth.authenticated)}
			<section class="person-auth-panel">
				<p>Authenticate to access this person's private media.</p>
				<form class="auth-panel" onsubmit={submitAuth}>
					{#if auth.configured}
						<label for="person-password">App password</label>
						<input id="person-password" type="password" autocomplete="current-password" bind:value={authPassword} required />
					{:else}
						<label for="person-token">API token</label>
						<input id="person-token" type="password" autocomplete="current-password" bind:value={authToken} required />
					{/if}
					{#if authError}<p class="auth-error" role="alert">{authError}</p>{/if}
					<button class="primary-action" type="submit" disabled={authSubmitting}>{authSubmitting ? 'Signing in…' : 'Sign in'}</button>
				</form>
			</section>
		{:else if pageError && !person}
			<p class="empty-state error-state" role="alert">{pageError}</p>
		{:else if person}
			{#if profile}
				<section class="tiktok-profile-card" aria-label="TikTok profile summary">
					{#if profile.avatar}<img class="tiktok-profile-avatar" src={profile.avatar} alt="" loading="lazy" />{/if}
					<div class="tiktok-profile-body">
						<div class="person-profile-name">{profile.nickname || profile.uniqueId}{profile.verified ? ' ✓' : ''}</div>
						{#if profile.signature}<p class="tiktok-profile-bio">{profile.signature}</p>{/if}
						<div class="tiktok-profile-stats">
							{#if formatCount(profile.followerCount) != null}<span><strong>{formatCount(profile.followerCount)}</strong> followers</span>{/if}
							{#if formatCount(profile.followingCount) != null}<span><strong>{formatCount(profile.followingCount)}</strong> following</span>{/if}
							{#if formatCount(profile.heartCount) != null}<span><strong>{formatCount(profile.heartCount)}</strong> likes</span>{/if}
							{#if formatCount(profile.videoCount) != null}<span><strong>{formatCount(profile.videoCount)}</strong> videos</span>{/if}
						</div>
					</div>
				</section>
			{/if}

			{#if person.tags?.length}
				<div class="tag-list-bar" aria-label="Person media tags">
					{#each visibleTags as item (item.tag)}
						<button type="button" class="tag-chip" class:active={tagFilter === item.tag} title={`${item.tag} (${item.count})`} onclick={() => setTagFilter(item.tag)}>{item.tag} ({item.count})</button>
					{/each}
					{#if person.tags.length > TAG_COLLAPSE_LIMIT}
						<button type="button" class="tag-list-toggle" aria-expanded={tagsExpanded} onclick={() => (tagsExpanded = !tagsExpanded)}>{tagsExpanded ? 'Show fewer tags' : `Show all ${person.tags.length} tags`}</button>
					{/if}
				</div>
			{/if}

			<SeenTogether {person} />

			{#if tagFilter}
				<div class="tag-filter-bar"><span>Filtering by {tagFilter}</span><button type="button" onclick={() => setTagFilter(null)}>Clear</button></div>
			{/if}

			<div class="person-gallery-controls">
				<select aria-label="Profile media layout" value={mediaView} onchange={(event) => { mediaView = event.currentTarget.value; saveBrowseState(); }}>
					<option value="timeline">Timeline</option><option value="grid">Grid</option><option value="masonry">Masonry</option>
				</select>
				<select aria-label="Sort profile media" value={mediaSort} onchange={(event) => setSort(event.currentTarget.value)}>
					<option value="date-desc">Newest first</option><option value="date-asc">Oldest first</option><option value="name">Filename A–Z</option><option value="size-desc">Largest first</option><option value="size-asc">Smallest first</option>
				</select>
				<select aria-label="Filter profile media by type" value={typeFilter || ''} onchange={(event) => setTypeFilter(event.currentTarget.value)}>
					<option value="">Photos and videos</option><option value="image">Photos</option><option value="video">Videos</option>
				</select>
				<select aria-label="Filter profile media by size" value={sizeFilter.label} onchange={(event) => setSizeFilter(event.currentTarget.value)}>
					{#each SIZE_PRESETS as preset (preset.label)}<option value={preset.label}>{preset.label}</option>{/each}
				</select>
				<select aria-label="Profile grid density" value={mediaDensity} onchange={(event) => { mediaDensity = event.currentTarget.value; saveBrowseState(); }}>
					<option value="compact">Card size: Small</option><option value="standard">Card size: Medium</option><option value="comfortable">Card size: Large</option>
				</select>
				<label class="person-group-control"><input type="checkbox" checked={groupPosts} onchange={(event) => { groupPosts = event.currentTarget.checked; saveBrowseState(); }} /> Group by post</label>
				<span class="person-selection-help">Selecting a collapsed post selects all its files.</span>
				{#if selectMode}<button id="person-select-all" type="button" disabled={loadingMore} title={loadingMore ? 'Available once all media has loaded' : undefined} onclick={toggleSelectAll}>{allVisibleSelected ? 'Deselect all' : 'Select all'}</button>{/if}
				<span class="status-bar" id="person-gallery-count" role="status">{visibleFiles.length} media · {galleryEntries.length} {galleryEntries.length === 1 ? 'post' : 'posts'}{loadingMore ? ` · Loading more media (${person.files.length} of ${person.total})…` : ''}</span>
			</div>
			{#if selectMode && selectedCount}
				<div class="bulk-bar">
					<span>{selectedCount} selected</span>
					<button type="button" onclick={bulkFavorite}>★ Favorite</button>
					{#if selectedFiles.some((file) => !file.vaultId)}<button type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(true)}>Add to Vault</button>{/if}
					{#if selectedFiles.some((file) => file.vaultId)}<button type="button" disabled={vaultMoving} onclick={() => bulkMoveVault(false)}>Move to Library</button>{/if}
					<button type="button" class="danger" onclick={bulkDelete}>Delete</button>
				</div>
			{/if}

			{#if loading && !person.files?.length}
				<p class="empty-state" role="status">Loading media…</p>
			{:else if !visibleFiles.length}
				<p class="empty-state">{person.files?.length ? sizeFilter === SIZE_PRESETS[0] ? 'No media matches the selected type filter.' : 'No media matches the selected filters.' : tagFilter ? `No media matches ${tagFilter}.` : 'No media found for this person.'}</p>
			{:else}
				<section class="media-grid" class:masonry id="person-media-grid" data-density={mediaDensity} aria-label="Person media" style:height={masonry ? `${masonry.height}px` : undefined} bind:clientWidth={gridWidth}>
					{#each galleryEntries as entry (entry.key)}
						{#if entry.showMonth}<div class="media-date-header">{entry.showMonth}</div>{/if}
						{#each entry.displayedFiles as file, index (file.url)}
							{@const selectionFiles = entry.stacked && !entry.expanded ? entry.files : [file]}
							{@const selected = selectionFiles.every((item) => selectedUrls.has(item.url))}
							<article class="media-card" class:selected data-url={file.url} style={masonry?.styles[file.url]}>
								<div class="media-thumb-wrap">
									{#if selectMode}
										<input class="media-select-checkbox" type="checkbox" checked={selected} aria-label={`Select ${selectionFiles.length} file(s) from ${filename(file.url)}`} onchange={() => toggleSelected(selectionFiles)} />
									{/if}
									<div class="media-thumb" class:is-video={file.type === 'video'} role="button" tabindex="0" aria-label={selectMode ? `Select ${selectionFiles.length} file(s)` : `Open ${file.type} ${filename(file.url)}`} onclick={() => selectMode ? toggleSelected(selectionFiles) : openMedia(file)} onkeydown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectMode ? toggleSelected(selectionFiles) : openMedia(file); } }}>
										{#if file.type === 'video'}<video src={file.url} poster={cardPicture(file.url)} preload="metadata" muted playsinline></video>
										{:else}<img src={cardPicture(file.url)} alt={filename(file.url)} loading="lazy" />{/if}
									</div>
									<PhotoSetBadge url={file.url} />
								</div>
								<div class="media-card-actions">
									{#if file.vaultId}<VaultBadge of="file" />{/if}
									<button class="fav-btn" type="button" aria-label={favoriteUrls.includes(file.url) ? 'Remove from favorites' : 'Add to favorites'} aria-pressed={favoriteUrls.includes(file.url)} onclick={() => void toggleFavorite(file.url)}>{favoriteUrls.includes(file.url) ? '★' : '☆'}</button>
								</div>
								<div class="media-card-meta">
									<span>{file.type === 'video' ? 'Video' : 'Photo'} · {readableDate(file.createdAt)}{#if file.size !== undefined && (sortsBySize || sizeFilter !== SIZE_PRESETS[0])}{` · ${formatBytes(file.size)}`}{/if}</span>
									{#if hasDetails(file)}
										<details class="person-card-details"><summary>Details &amp; tags</summary>
											{#if file.author}<div class="media-author">{#if file.author.avatarUrl}<img class="media-author-avatar" src={file.author.avatarUrl} alt="" loading="lazy" />{/if}{#if file.author.handle}<a href={`https://www.tiktok.com/${file.author.handle.startsWith('@') ? file.author.handle : `@${file.author.handle}`}`} target="_blank" rel="noopener noreferrer">{file.author.handle}</a>{:else}<span>{file.author.name}</span>{/if}</div>{/if}
											{#if file.stats}<div class="media-stats">{#if file.stats.likes != null}❤ {file.stats.likes} {/if}{#if file.stats.comments != null}💬 {file.stats.comments} {/if}{#if file.stats.shares != null}↻ {file.stats.shares}{/if}</div>{/if}
											{#if file.description}<div class="media-description" title={file.description}>{file.description.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim()}</div>{/if}
											{#if hashtags(file.description).length}<div class="media-tags">{#each hashtags(file.description) as tag (tag)}<button class="tag-chip" type="button" onclick={(event) => { event.stopPropagation(); setTagFilter(tag); }}>{tag}</button>{/each}</div>{/if}
										</details>
									{/if}
								</div>
								{#if entry.stacked && index === 0}<button class="person-stack-toggle" type="button" aria-expanded={entry.expanded} onclick={() => togglePost(entry.key)}>{entry.expanded ? `Collapse ${entry.files.length} files` : `Show all ${entry.files.length} files`}</button>{/if}
							</article>
						{/each}
					{/each}
				</section>
			{/if}
			<section id="person-face-review" aria-label="Face review" hidden={!facesExpanded || !person.faces?.length}>
				{#if facesExpanded && person.faces?.length}
					<SplitSuggestions {person} people={otherPeople} onmoved={() => { void loadPerson(); void loadNames(); }} onopen={openFiles} ondeleted={groupDeleted} />
					<p class="person-confidence-help">The share that look alike is measured on up to 150 of the clearest faces, against the largest group of them. It does not verify who this is.</p>
					<div class="face-review-grid">
						{#each person.faces as face, index (face.id)}
							<article class="face-review-card" class:is-cover={Boolean(face.isCover)} class:keyboard-focused={focusedFaceIndex === index} tabindex="-1" onfocusin={() => (focusedFaceIndex = index)}>
								<img src={portraitVersion ? face.cropUrl + '?portrait=' + portraitVersion : face.cropUrl} alt="Detected face" loading="lazy" />
								<button type="button" class="face-reject-btn" aria-label="Remove this face detection" title="Not this person — remove this face detection" onclick={() => rejectFace(face)}>×</button>
								<label class="face-reject-select"><input type="checkbox" checked={pendingRejectIds.includes(face.id)} onchange={() => toggleFaceSelection(face.id)} /> Reject</label>
								{#if otherPeople.length}
									<PersonPicker class="face-move-input" people={otherPeople} label="Move this face to another person" placeholder="Move to…" bind:value={moveDrafts[face.id]} onpick={(target) => void moveFace(face, target.id)} />
								{/if}
								{#if face.pinned}<button type="button" class="face-unpin-btn" onclick={() => updateFace(face, { unpin: true }, 'Face will be reclustered on the next scan.')}>Unpin</button>{/if}
								<button type="button" class="face-cover-btn" title={face.isCover ? 'Revert to the automatic cover' : 'Set as the cover photo'} onclick={() => updateFace(face, { setCover: true }, face.isCover ? 'Automatic cover restored.' : 'Cover photo updated.')}>{face.isCover ? '★ Cover' : '☆ Set as cover'}</button>
							</article>
						{/each}
					</div>
					{#if pendingRejectIds.length}
						<div class="bulk-bar face-review-actions">
							<span>{pendingRejectIds.length} face(s) selected</span>
							<button class="danger" type="button" disabled={rejectInFlight} onclick={rejectFaces}>Reject selected</button>
							<button type="button" onclick={() => (pendingRejectIds = [])}>Cancel</button>
						</div>
					{/if}
				{/if}
			</section>
		{:else if pageError}
			<p class="empty-state error-state" role="alert">{pageError}</p>
		{/if}
	</main>
	<MergePreviewDialog bind:this={mergePreview} onmerged={mergeCompleted} onclosed={() => (mergeDraft = '')} />

	{#if toastMessage}<div class="toast-container"><div class:toast-error={toastIsError} class="toast" role={toastIsError ? 'alert' : 'status'}><span>{toastMessage}</span><button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={() => (toastMessage = '')}>×</button></div></div>{/if}
	<button class="back-to-top" type="button" aria-label="Back to top" title="Back to top" hidden={!backToTopVisible} onclick={() => window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })}>
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
	</button>
</div>

<style>
	#person-face-review { scroll-margin-top:90px; }
	.face-review-card.keyboard-focused:focus-within, .face-review-card.keyboard-focused:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
	.person-page-view {
		min-height: 100vh;
	}

	.person-detail-header {
		padding: 18px 26px;
	}

	.person-meta {
		min-width: 0;
	}

	.person-auth-panel {
		max-width: 480px;
		margin: 24px auto;
		padding: 20px;
		border: 1px solid var(--border);
		border-radius: var(--card-radius);
		background: var(--card-bg);
	}

	.person-auth-panel > p {
		color: var(--muted);
	}

	.person-auth-panel .auth-panel {
		display: grid;
		gap: 12px;
	}

	.person-rename-row {
		margin-top: 10px;
	}

	.person-page-view .media-thumb {
		display: grid;
		place-items: center;
		overflow: hidden;
		border: 0;
		padding: 0;
		width: 100%;
		background: var(--bg);
	}

	.person-page-view .media-thumb img,
	.person-page-view .media-thumb video {
		display: block;
		width: 100%;
		aspect-ratio: 9 / 16;
		object-fit: cover;
	}

	/* The heights here add up to the CARD_ numbers above. */
	#person-media-grid.masonry { display: block; position: relative; }
	#person-media-grid.masonry .media-card { position: absolute; box-sizing: border-box; display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); grid-auto-rows: auto; gap: 6px; }
	.masonry :is(.media-thumb-wrap, .media-thumb) { height: 100%; min-height: 0; }
	.masonry .media-thumb { grid-template-rows: minmax(0, 1fr); }
	.person-page-view .masonry .media-thumb :is(img, video) { height: 100%; aspect-ratio: auto; }
	#person-media-grid.masonry .media-card-meta { position: relative; box-sizing: border-box; height: 26px; line-height: 16px; }
	#person-media-grid.masonry .media-card-meta:has(details) { height: 48px; }
	.masonry .media-card-meta > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.masonry .person-stack-toggle { box-sizing: border-box; height: 30px; margin: 0; padding-block: 0; }
	/* Opens over the cards below it, which must not move. */
	.masonry .person-card-details[open] { position: absolute; z-index: 3; top: 30px; left: -4px; right: -4px; padding: 0 6px 6px; border-radius: 8px; background: var(--card-bg); box-shadow: 0 4px 14px #0006; }

	.person-page-view .media-tags {
		display: flex;
		flex-wrap: wrap;
		gap: 5px;
	}

	.person-page-view .media-tags .tag-chip {
		padding: 2px 6px;
	}

	@media (max-width: 768px) {
		/* The left inset clears the floating sidebar toggle. */
		.person-detail-header {
			padding: 12px 16px 12px 64px;
		}
	}
</style>
