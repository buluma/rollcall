<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import { getContext, onMount, tick } from 'svelte';
	import MergePreviewDialog from '#lib/MergePreviewDialog.svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import VaultBadge from '#lib/VaultBadge.svelte';
	import { exactPerson, personLabel } from '#lib/person-picker.js';
	import ActiveFilters from '#lib/ActiveFilters.svelte';
	import { activePills, PEOPLE_PILLS, resetPill } from '#lib/filter-pills.js';
	import { filterParamsPresent, filtersFromParams, filtersToParams, PEOPLE_URL_FILTERS, urlWithFilters } from '#lib/url-filters.js';
	import {
		ApiError,
		clearStoredToken,
		getAuthStatus,
		getStoredToken,
		passwordLogin,
		requestJson,
		setStoredToken
	} from '#lib/rollcall-api.js';

	/**
	 * @typedef {object} PersonCard
	 * @property {string | null} [slug]
	 * @property {string} id
	 * @property {string} [name]
	 * @property {number} count Faces in this person; the persons list always sends it.
	 * @property {string[]} [mediaUrls]
	 * @property {boolean} [isUnidentified]
	 * @property {number | null} [qualityReviewedAt]
	 * @property {number} [confidence]
	 * @property {string} [faceUrl]
	 * @property {boolean} [favorite]
	 * @property {'all' | 'some'} [vaultShare] How much of their media is in the Vault; absent while it is locked.
	 */
	/** @typedef {{id: string, name?: string, faceUrl?: string | null, count?: number}} PersonName */
	/** @typedef {{search: string, hideSingles: boolean, favoritesOnly: boolean, group: string, vault: string, sort: string, date: string}} PeopleFilters */
	/** @typedef {Record<string, unknown> & {personOrder?: unknown, scrollY?: unknown}} BrowseContext */

	const PAGE_SIZE = 60;
	// Session-scoped browse context shared with the legacy page and the person
	// page, which reads personOrder for prev/next. Opening a person and coming
	// back returns to the same grid; a new browser session starts at defaults.
	const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';
	const SORT_VALUES = ['', 'count', 'latest', 'added'];
	const VAULT_VALUES = ['', 'only', 'hide'];
	const DATE_VALUES = ['', 'today', 'week', 'month', 'older'];

	/** @typedef {{loading: boolean} & import('#lib/rollcall-api.js').AuthStatus} PageAuth */
	let auth = $state(/** @type {PageAuth} */ ({ loading: true, configured: false, authenticated: false, via: null }));
	/** @type {{getAuthStatus: () => import('#lib/rollcall-api.js').AuthStatus, peopleLoaded: () => void}} */
	const shell = getContext('rollcall-shell');
	let authRequired = $state(false);
	let authPassword = $state('');
	let authToken = $state('');
	let authError = $state('');
	let authSubmitting = $state(false);

	/** @type {PeopleFilters} */
	let filters = $state({ search: '', hideSingles: true, favoritesOnly: false, group: '', vault: '', sort: 'count', date: '' });
	const sizes = ['Compact', 'Comfortable', 'Large'];
	let density = $state('Comfortable');
	/** @type {HTMLDialogElement | undefined} */
	let preview = $state();
	let previewId = $state('');

	/** @param {string} size */
	function setDensity(size) {
		density = size;
		try { localStorage.setItem('rollcall-people-density', size); } catch { /* Storage disabled. */ }
	}

	/** @param {string} group */
	function showGroup(group) {
		filters.favoritesOnly = group === 'favorites';
		updateFilter('group', filters.favoritesOnly ? '' : group);
	}

	/** @param {PersonCard} person */
	function mediaLabel(person) {
		const count = new Set(person.mediaUrls).size;
		return count === 1 ? '1 media item' : count + ' media items';
	}

	/** @param {PersonCard} person */
	function openPreview(person) {
		previewId = person.id;
		preview?.showModal();
	}

	/** @param {KeyboardEvent} event */
	function navigatePreview(event) {
		if (!preview?.open || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
		event.preventDefault();
		const index = people.findIndex((person) => person.id === previewId);
		const next = people[index + (event.key === 'ArrowLeft' ? -1 : 1)];
		if (next) previewId = next.id;
	}

	let selecting = $state(false);
	let savingReview = $state(false);
	let showTop = $state(false);
	/** @type {string[]} */
	let selected = $state([]);

	function clearSelection() {
		selected = [];
		selecting = false;
	}

	/** @param {boolean} reviewed */
	async function reviewSelected(reviewed) {
		const ids = selected;
		const failed = [];
		const updated = new Set();
		savingReview = true;
		for (const id of ids) {
			try {
				await requestJson('/api/media/persons/' + encodeURIComponent(id) + '/quality-review', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ reviewed })
				});
				const person = people.find((item) => item.id === id);
				updated.add(id);
				if (person) person.qualityReviewedAt = reviewed ? Date.now() : null;
			} catch (error) {
				failed.push(id);
				if (error instanceof ApiError && error.status === 401) {
					authRequired = true;
					break;
				}
			}
		}
		savingReview = false;
		if (authRequired) {
			clearSelection();
			return;
		}
		if (selected === ids) {
			selected = failed;
			selecting = failed.length > 0;
		}
		if (updated.size) {
			window.dispatchEvent(new Event('inbox-reviewed'));
			if (filters.group === 'review' && reviewed) {
				if (selecting && failed.length) {
					// Keep failed cards from later pages visible for retry. Successful
					// reviews leave the queue, moving the next page forward by that count.
					people = people.filter((person) => !updated.has(person.id));
					peopleOffset -= updated.size;
					peopleTotal -= updated.size;
				} else await loadPeople(true);
			}
		}
		recheckLoadMore?.();
		notify(failed.length ? failed.length + ' could not be updated' : ids.length + (ids.length === 1 ? ' person updated' : ' people updated'), !!failed.length);
	}

	let filterPanelOpen = $state(false);
	/** @type {PersonCard[]} */
	let people = $state([]);
	const current = $derived(people.find((person) => person.id === previewId));
	let peopleTotal = $state(0);
	let peopleOffset = $state(0);
	let loading = $state(false);
	let loadingMore = $state(false);
	let pageError = $state('');
	let vaultLocked = $state(false);
	let toastMessage = $state('');
	let editingPersonId = $state('');
	/** @type {Record<string, string>} */
	let renameDrafts = $state({});
	/** @type {Record<string, string>} */
	let mergeDrafts = $state({});
	// The person last picked from each card's "Merge into" list, by card.
	/** @type {Record<string, string>} */
	let mergeTargets = {};
	/** @type {PersonName[]} */
	let personNames = $state([]);
	/** @type {MergePreviewDialog} */
	let mergePreview;
	let listRequestId = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let searchTimer;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let toastTimer;

	/** @returns {BrowseContext} */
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
			group: saved.peopleGroup === 'unnamed' || saved.peopleGroup === 'review' ? saved.peopleGroup : '',
			search: typeof saved.searchTerm === 'string' ? saved.searchTerm : filters.search,
			hideSingles: typeof saved.hideSingles === 'boolean' ? saved.hideSingles : filters.hideSingles,
			favoritesOnly: typeof saved.favoritesOnly === 'boolean' ? saved.favoritesOnly : filters.favoritesOnly,
			vault: VAULT_VALUES.includes(/** @type {string} */ (saved.personsVaultFilter)) ? /** @type {string} */ (saved.personsVaultFilter) : filters.vault,
			sort: SORT_VALUES.includes(/** @type {string} */ (saved.personsSort)) ? /** @type {string} */ (saved.personsSort) : filters.sort,
			date: DATE_VALUES.includes(/** @type {string} */ (saved.personsDateFilter)) ? /** @type {string} */ (saved.personsDateFilter) : filters.date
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
					peopleGroup: filters.group,
					searchTerm: filters.search,
					hideSingles: filters.hideSingles,
					favoritesOnly: filters.favoritesOnly,
					personsVaultFilter: filters.vault,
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
	// A pending URL write must not land after another page's navigation starts.
	beforeNavigate(({ to }) => {
		saveBrowseState();
		if (!to || to.url.pathname !== window.location.pathname) clearTimeout(urlSyncTimer);
	});

	// The filters are mirrored into the URL (RC-84) so a filtered People view
	// can be bookmarked, shared and restored with back/forward.
	/** @param {Record<string, unknown>} value */
	const urlFilterKey = (value) => filtersToParams(value, PEOPLE_URL_FILTERS).toString();
	let urlSyncReady = $state(false);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let urlSyncTimer;
	// Where our own URL sync is going; filters may change again on the way.
	let syncingTo = '';

	// A URL with filter params is the whole filtered view: filters it doesn't
	// name go back to their defaults.
	/** @param {URL} url */
	function applyUrlFilters(url) {
		clearTimeout(searchTimer);
		filters = /** @type {PeopleFilters} */ (filtersFromParams(url.searchParams, PEOPLE_URL_FILTERS));
	}

	// Replaces the history entry; typing waits for the search debounce so a
	// search isn't one navigation per keystroke.
	function scheduleUrlSync() {
		clearTimeout(urlSyncTimer);
		const shown = filtersFromParams(new URLSearchParams(window.location.search), PEOPLE_URL_FILTERS);
		urlSyncTimer = setTimeout(syncUrl, filters.search === shown.search ? 0 : 300);
	}

	function syncUrl() {
		// Already heading to another page: replacing the entry would cancel that.
		if (navigating.to && navigating.to.url.pathname !== window.location.pathname) return;
		const next = urlWithFilters(new URL(window.location.href), filters, PEOPLE_URL_FILTERS);
		if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
		const target = (syncingTo = new URL(next, window.location.href).href);
		void goto(next, { replace: true, reset: false }).finally(() => {
			if (syncingTo === target) syncingTo = '';
		});
	}

	$effect(() => {
		if (!urlSyncReady) return;
		// Read here so the effect reruns when a filter changes.
		urlFilterKey(filters);
		scheduleUrlSync();
	});

	// Links and back/forward to People keep this page mounted.
	afterNavigate(({ from, to, type }) => {
		if (!from || !to || from.url.pathname !== to.url.pathname) return;
		// The filters are right, also when they have changed since: then the next
		// sync is due. Taking them from this URL would undo that change.
		if (type === 'goto' && to.url.href === syncingTo) return;
		const params = to.url.searchParams;
		// A link to what is already showing.
		if (urlFilterKey(filtersFromParams(params, PEOPLE_URL_FILTERS)) === urlFilterKey(filters)) return;
		// A plain / link (the sidebar) keeps the current filters; back/forward
		// restores the whole view the entry showed.
		if (type !== 'popstate' && !filterParamsPresent(params, PEOPLE_URL_FILTERS)) return;
		applyUrlFilters(to.url);
		void loadPeople(true);
	});

	// The Load more button doubles as the sentinel for incremental paging.
	// Paused while a returning visit reloads its earlier pages.
	let restoring = false;
	/** @type {(() => void) | null} */
	let recheckLoadMore = null;
	/** @param {HTMLElement} node */
	function autoLoadMore(node) {
		const observer = new IntersectionObserver(
			// A busy main thread can batch several records for the button; only
			// the newest reflects where it is now.
			(entries) => {
				if (entries[entries.length - 1].isIntersecting && !restoring && !savingReview && !loading && !loadingMore && peopleOffset < peopleTotal) void loadPeople(false);
			},
			{ rootMargin: '400px' }
		);
		observer.observe(node);
		// The observer only reports changes: a button already in view when a
		// load finishes would never fire again, stalling auto-loading.
		// Observing afresh reports its current state once more.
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

	// Escape or a click elsewhere closes an open card ⋯ menu.
	/** @param {KeyboardEvent | MouseEvent} event */
	function closeCardMenus(event) {
		for (const menu of document.querySelectorAll('details.person-actions-menu[open]')) {
			if (event.type === 'keydown' ? /** @type {KeyboardEvent} */ (event).key === 'Escape' : !menu.contains(/** @type {Node | null} */ (event.target))) /** @type {HTMLDetailsElement} */ (menu).open = false;
		}
	}

	// The card markup always renders a summary, a .control-panel-content panel
	// and sits inside #main-content, so the lookups below are non-null.
	/** @param {HTMLDetailsElement} menu */
	function positionCardMenu(menu) {
		const trigger = /** @type {HTMLElement} */ (menu.querySelector('summary'));
		const panel = /** @type {HTMLElement} */ (menu.querySelector('.control-panel-content'));
		const workspace = /** @type {HTMLElement} */ (menu.closest('#main-content'));
		const gap = 8;

		function update() {
			if (!menu.open) return;
			const { left: workspaceLeft, right: workspaceRight } = workspace.getBoundingClientRect();
			const { clientWidth, clientHeight } = document.documentElement;
			const left = Math.max(0, workspaceLeft) + gap;
			const right = Math.min(clientWidth, workspaceRight) - gap;
			panel.style.maxWidth = `${right - left}px`;
			const anchor = trigger.getBoundingClientRect();
			// A fixed panel would otherwise stay pinned over other cards (with this
			// person's Delete button) once its own card scrolls out of view.
			if (anchor.bottom < 0 || anchor.top > clientHeight) {
				menu.open = false;
				return;
			}
			const { width, height } = panel.getBoundingClientRect();
			const below = anchor.bottom + gap;
			const above = anchor.top - gap - height;
			const top = below + height > clientHeight - gap && above >= gap ? above : below;
			panel.style.left = `${Math.max(left, Math.min(anchor.right - width, right - width))}px`;
			panel.style.top = `${Math.max(gap, Math.min(top, clientHeight - gap - height))}px`;
			panel.dataset.positioned = '';
		}

		// Scrolls fire many times per frame and include ones inside the panel
		// itself, so coalesce page scrolls into one update per frame.
		let frame = 0;
		/** @param {Event} event */
		function scrolled(event) {
			if (frame || panel.contains(/** @type {Node | null} */ (event.target))) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				update();
			});
		}

		menu.dataset.floating = '';
		const observer = new ResizeObserver(update);
		function toggle() {
			if (menu.open) {
				update();
				observer.observe(workspace);
				observer.observe(panel);
				window.addEventListener('resize', update);
				window.addEventListener('scroll', scrolled, true);
			} else stop();
		}
		function stop() {
			// Hidden again until the next open has been positioned, so it never
			// paints a frame at stale coordinates (see app.css).
			delete panel.dataset.positioned;
			observer.disconnect();
			cancelAnimationFrame(frame);
			frame = 0;
			window.removeEventListener('resize', update);
			window.removeEventListener('scroll', scrolled, true);
		}
		menu.addEventListener('toggle', toggle);
		return { destroy: () => { stop(); menu.removeEventListener('toggle', toggle); } };
	}

	function mediaChanged() { void loadPeople(true); void loadPersonNames(); }

	let mounted = false;
	onMount(() => {
		mounted = true;
		try {
			const size = localStorage.getItem('rollcall-people-density');
			if (size && sizes.includes(size)) density = size;
		} catch { /* Storage disabled. */ }
		const saved = restoreBrowseState();
		const sessionFilters = urlFilterKey(filters);
		const url = new URL(window.location.href);
		// URL filters (RC-84) win over the session's; with none, the session's
		// filters stay and are written into the URL.
		if (filterParamsPresent(url.searchParams, PEOPLE_URL_FILTERS)) applyUrlFilters(url);
		urlSyncReady = true;
		const focusSearch = url.searchParams.get('focus') === 'search';
		// Earlier pages and the scroll position only belong to the view that was left.
		const returning = saved.activeTab === 'people' && urlFilterKey(filters) === sessionFilters;
		void initialize(returning ? saved : null).then(async () => {
			// "/" from a person page lands here to search People.
			if (!focusSearch) return;
			await tick();
			document.getElementById('search')?.focus();
		});
		return () => {
			mounted = false;
			clearTimeout(searchTimer);
			clearTimeout(urlSyncTimer);
			clearTimeout(toastTimer);
		};
	});

	/** @param {BrowseContext | null} [returning] */
	async function initialize(returning = null) {
		try {
			setAuthStatus(shell.getAuthStatus());
			restoring = Boolean(returning);
			await loadPeople(true);
			if (!mounted) return;
			if (returning) await restorePosition(returning);
			restoring = false;
			if (!authRequired) await loadPersonNames();
		} catch (error) {
			restoring = false;
			pageError = /** @type {Error} */ (error).message || 'Could not connect to the Rollcall API.';
		}
	}

	// Coming back to People: load as many pages as were showing, then scroll
	// back to where the grid was left.
	/** @param {BrowseContext} saved */
	async function restorePosition(saved) {
		const target = Array.isArray(saved.personOrder) ? saved.personOrder.length : 0;
		while (people.length < target && peopleOffset < peopleTotal && !pageError && !authRequired) {
			const before = people.length;
			await loadPeople(false);
			if (people.length === before) break;
		}
		await tick();
		const scrollY = /** @type {number} */ (saved.scrollY);
		if (Number.isFinite(scrollY) && scrollY > 0) window.scrollTo(0, scrollY);
	}

	/** @param {import('#lib/rollcall-api.js').AuthStatus} status */
	function setAuthStatus(status) {
		auth = { loading: false, ...status };
		authRequired = false;
		authError = '';
	}

	/** @param {unknown} error */
	function handleApiError(error) {
		pageError = /** @type {Error} */ (error).message || 'Rollcall could not complete the request.';
		if (error instanceof ApiError && error.status === 401) {
			authRequired = true;
			pageError = '';
		}
	}

	// Card actions report failures as toasts; pageError replaces the grid and
	// is reserved for a failed list load.
	/** @param {unknown} error @param {string} prefix */
	function handleActionError(error, prefix) {
		if (error instanceof ApiError && error.status === 401) authRequired = true;
		else notify(`${prefix}: ${/** @type {Error} */ (error).message || 'Rollcall could not complete the request.'}`, true);
	}

	async function loadPeople(reset = true) {
		const requestId = ++listRequestId;
		const offset = reset ? 0 : peopleOffset;
		if (reset) {
			clearTimeout(searchTimer);
			clearSelection();
			loading = true;
		}
		else loadingMore = true;
		pageError = '';
		const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
		const search = filters.search.trim();
		if (search) params.set('search', search);
		if (filters.hideSingles) params.set('minCount', '2');
		if (filters.favoritesOnly) params.set('favoritesOnly', 'true');
		if (filters.group) params.set('unidentified', 'true');
		if (filters.group === 'review') params.set('qualityReview', 'unreviewed');
		if (filters.vault) params.set('vault', filters.vault);
		if (filters.sort) params.set('sort', filters.sort);
		if (filters.date) {
			params.set('date', filters.date);
			if (filters.date === 'today') params.set('dateOffset', String(new Date().getTimezoneOffset()));
		}
		try {
			/** @type {{persons?: PersonCard[], total?: number}} */
			const data = await requestJson(`/api/media/persons?${params}`);
			if (requestId !== listRequestId) return;
			people = reset ? data.persons || [] : [...people, ...(data.persons || [])];
			if (reset) clearSelection();
			peopleOffset = offset + (data.persons || []).length;
			peopleTotal = typeof data.total === 'number' ? data.total : people.length;
			vaultLocked = false;
		} catch (error) {
			if (requestId !== listRequestId) return;
			vaultLocked = filters.vault === 'only' && error instanceof ApiError && error.status === 403;
			if (vaultLocked) people = [];
			else handleApiError(error);
		} finally {
			if (requestId === listRequestId) {
				loading = false;
				loadingMore = false;
				void tick().then(() => {
					if (reset && mounted && requestId === listRequestId) shell.peopleLoaded();
					recheckLoadMore?.();
				});
			}
		}
	}

	async function loadPersonNames() {
		try {
			/** @type {{persons?: PersonName[]}} */
			const data = await requestJson('/api/media/persons-names');
			personNames = data.persons || [];
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) authRequired = true;
		}
	}

	/**
	 * @template {keyof PeopleFilters} K
	 * @param {K} key
	 * @param {PeopleFilters[K]} value
	 */
	function updateFilter(key, value) {
		filters[key] = value;
		loadPeople(true);
	}

	const activeFilters = $derived(activePills(filters, PEOPLE_PILLS));

	/** @param {string} key */
	function removeFilter(key) {
		if (key === 'search') clearTimeout(searchTimer);
		filters = resetPill(filters, key, PEOPLE_PILLS);
		loadPeople(true);
	}

	/** @param {Event & {currentTarget: HTMLInputElement}} event */
	function handleSearchInput(event) {
		// Invalidate the previous response during the debounce window too.
		listRequestId++;
		clearSelection();
		loading = true;
		filters.search = event.currentTarget.value;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => loadPeople(true), 300);
	}

	function clearFilters() {
		clearTimeout(searchTimer);
		filters = { search: '', hideSingles: false, favoritesOnly: false, group: '', vault: '', sort: 'count', date: '' };
		loadPeople(true);
	}

	/** @param {string} message */
	function notify(message, isError = false) {
		clearTimeout(toastTimer);
		toastMessage = message;
		toastIsError = isError;
		toastTimer = setTimeout(() => (toastMessage = ''), 3600);
	}

	let toastIsError = $state(false);

	/** @param {PersonCard} person */
	function beginRename(person) {
		editingPersonId = person.id;
		renameDrafts[person.id] = person.isUnidentified ? '' : person.name || '';
	}

	function cancelRename() {
		editingPersonId = '';
	}

	/** @param {PersonCard} person */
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
			if (filters.group) await loadPeople(true);
			else people = people.map((item) => (item.id === person.id ? { ...item, isUnidentified: false, name } : item));
			editingPersonId = '';
			await loadPersonNames();
			notify('Person renamed.');
		} catch (error) {
			handleActionError(error, 'Rename failed');
		}
	}

	/** @param {PersonCard} person */
	async function toggleFavorite(person) {
		try {
			/** @type {{favorite?: boolean}} */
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

	/** @param {PersonCard} person */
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

	/** @param {PersonCard} source */
	function startMerge(source) {
		const typed = (mergeDrafts[source.id] || '').trim();
		const picked = personNames.find((item) => item.id === mergeTargets[source.id]);
		// A picked person counts only while the field still shows their name;
		// otherwise accept typed text that names exactly one other person.
		const target = picked && personLabel(picked) === typed ? picked : exactPerson(personNames, typed, { excludeId: source.id });
		if (!target || target.id === source.id) {
			notify('Choose another person from the list.', true);
			return;
		}
		void mergePreview.open(source.id, target.id);
	}

	/** @param {string} id @returns {Promise<PersonName[]>} */
	async function loadMergeSuggestions(id) {
		/** @type {{suggestions?: PersonName[]}} */
		const result = await requestJson(`/api/media/persons/${encodeURIComponent(id)}/merge-suggestions`);
		return result.suggestions || [];
	}

	async function mergeCompleted() {
		await loadPeople(true);
		await loadPersonNames();
		notify('People merged. Media files were not deleted.');
	}

	/** @param {SubmitEvent} event */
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
			authError = /** @type {Error} */ (error).message || 'Sign-in failed.';
			if (!auth.configured) clearStoredToken();
		} finally {
			authSubmitting = false;
		}
	}

	/** @param {string} id */
	function personDetailHref(id) {
		return `/person/${encodeURIComponent(id)}`;
	}

	/** @param {PersonCard} person */
	function personName(person) {
		return person.name || person.id;
	}

</script>

<svelte:window onscroll={() => showTop = window.scrollY > 400} onrollcall-media-changed={mediaChanged} onpagehide={saveBrowseState} />
<svelte:document onkeydown={(event) => { closeCardMenus(event); navigatePreview(event); }} onclick={closeCardMenus} />

<svelte:head>
	<title>People · Rollcall</title>
	<meta name="description" content="Browse the people found in your Rollcall media library." />
</svelte:head>

<div class="people-shell">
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
			<section class="toolbar people-toolbar" aria-label="People filters">
				<input
					id="search"
					type="search"
					placeholder="Search people…"
					aria-label="Search people"
					value={filters.search}
					oninput={handleSearchInput}
				/>
				<select aria-label="Sort people by" value={filters.sort} onchange={(event) => updateFilter('sort', event.currentTarget.value)}>
					<option value="count">Most faces</option>
					<option value="latest">Latest media</option>
					<option value="added">Recently added</option>
					<option value="">Default</option>
				</select>
				<div class="density">
					{#each sizes as size, index}
						{@const step = 24 / (4 - index)}
						<button type="button" title={size + ' grid'} aria-label={size + ' grid'} aria-pressed={density === size} onclick={() => setDensity(size)}>
							<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
								{#each Array((4 - index) ** 2) as _, cell}
									<rect x={cell % (4 - index) * step} y={Math.floor(cell / (4 - index)) * step} width={step - 2} height={step - 2} rx="1" fill="currentColor" />
								{/each}
							</svg>
						</button>
					{/each}
				</div>
				<button type="button" class="secondary-action" disabled={savingReview || loading || !people.length} aria-pressed={selecting} onclick={() => selecting ? clearSelection() : selecting = true}>Select people</button>
				<details class="control-panel people-filters" bind:open={filterPanelOpen}>
					<summary aria-controls="people-filter-panel">Filters</summary>
				</details>
				<div id="people-filter-panel" class="control-panel-content" hidden={!filterPanelOpen}>
					<label class="checkbox-label">
						<input type="checkbox" checked={filters.hideSingles} onchange={(event) => updateFilter('hideSingles', event.currentTarget.checked)} />
						Hide people with only one match
					</label>
					<select aria-label="Filter people by Vault" value={filters.vault} onchange={(event) => updateFilter('vault', event.currentTarget.value)}>
						<option value="">Vault: show everyone</option>
						<option value="only">Vault: only</option>
						<option value="hide">Vault: hide</option>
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
			<div class="groups">
				{#each [['', 'All'], ['favorites', 'Favorites'], ['unnamed', 'Unnamed'], ['review', 'Needs review']] as [key, label]}
					<button type="button" aria-pressed={(filters.favoritesOnly ? 'favorites' : filters.group) === key} onclick={() => showGroup(key)}>{label}</button>
				{/each}
			</div>
			<ActiveFilters id="people-active-filters" pills={activeFilters} onRemove={removeFilter} onClear={clearFilters} />

			<dialog bind:this={preview} aria-label={current ? personName(current) : 'Preview'} onclose={() => previewId = ''}>
				{#if current}
					<img src={current.faceUrl || '/favicon.svg'} alt={personName(current)} />
					<h2>{personName(current)}</h2>
					<p>{mediaLabel(current)} · {current.count} {current.count === 1 ? 'face' : 'faces'}{typeof current.confidence === 'number' && current.count > 1 ? ' · ' + Math.round(current.confidence * 100) + '% look alike' : ''}</p>
					<a href={personDetailHref(current.slug || current.id)}>View media</a>
				{/if}
				<button type="button" onclick={() => preview?.close()}>Close</button>
			</dialog>
			{#if pageError}
				<p class="empty-state error-state" role="alert">Could not load people: {pageError}</p>
			{:else if loading && people.length === 0}
				<div class="persons-grid" data-density={density} role="status" aria-label="Loading people">
					{#each Array(12) as _}<div class="placeholder" aria-hidden="true"></div>{/each}
				</div>
			{:else if people.length === 0}
				<p class="empty-state" role="status">
					{vaultLocked ? 'Unlock the Vault to see the people in it.' : activeFilters.length ? 'No people match the current filters.' : 'No people yet. Add media to your Library to get started.'}
				</p>
				<div class="empty-state-actions">
					{#if vaultLocked}<a class="empty-state-link" href="/vault">Open Vault</a>{/if}
					{#if activeFilters.length}
						<button type="button" class="primary-action" onclick={clearFilters}>Clear filters</button>
					{:else}
						<button type="button" class="primary-action" onclick={() => window.dispatchEvent(new Event('rollcall-add-media'))}>Add media</button>
					{/if}
				</div>
			{:else}
				<p class="people-count" aria-live="polite">Showing {people.length} of {peopleTotal} {peopleTotal === 1 ? 'person' : 'people'}</p>
				{#if selecting}
					<div class="selection-bar">
						<strong aria-live="polite">{selected.length} selected</strong>
						<button type="button" disabled={savingReview || loadingMore || !selected.length} onclick={() => reviewSelected(true)}>Mark reviewed</button>
						<button type="button" class="secondary-action" disabled={savingReview || loadingMore || !selected.length} onclick={() => reviewSelected(false)}>Mark unreviewed</button>
						<button type="button" class="secondary-action" disabled={savingReview} onclick={clearSelection}>Cancel</button>
					</div>
				{/if}
				<section class="persons-grid" data-density={density} aria-label="People" aria-busy={loading || loadingMore}>
					{#each people as person (person.id)}
						<article class="person-card" class:selecting>
							{#if person.isUnidentified && !person.qualityReviewedAt}
								<span class="review-flag">Review</span>
							{/if}
							{#if selecting}
								<label class="pick">
									<img src={person.faceUrl || '/favicon.svg'} alt="" loading="lazy" />
									<input type="checkbox" aria-label={'Select ' + personName(person)} value={person.id} bind:group={selected} disabled={savingReview} />
								</label>
							{:else}
								<a class="person-card-image-link" title="Space to preview" onkeydown={(event) => {
									if (event.key !== ' ') return;
									event.preventDefault();
									openPreview(person);
								}} href={personDetailHref(person.slug || person.id)} aria-label={`View all media for ${personName(person)}`}>
									<img src={person.faceUrl || '/favicon.svg'} alt={personName(person)} loading="lazy" />
								</a>
							{/if}
							{#if person.vaultShare}<VaultBadge of={person.vaultShare} />{/if}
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
										onkeydown={(event) => {
											if (event.key === 'Enter') saveRename(person);
											else if (event.key === 'Escape') cancelRename();
										}}
									/>
									<button type="button" onclick={() => saveRename(person)}>Save</button>
									<button type="button" class="secondary-action" onclick={cancelRename}>Cancel</button>
								</div>
							{:else}
								<div class="name-row">
									{#if person.isUnidentified || !person.name}
										<button type="button" class="add-name" onclick={() => beginRename(person)}>Add name</button>
									{:else}
										<span class="person-card-name">{personName(person)}</span>
										<button type="button" class="rename-btn" title={`Rename ${personName(person)}`} aria-label={`Rename ${personName(person)}`} onclick={() => beginRename(person)}>✎</button>
									{/if}
								</div>
							{/if}
							<div class="person-card-footer">
								<div class="person-meta">
									<span title={person.count + (person.count === 1 ? ' face' : ' faces')}>
										{#if person.mediaUrls}{mediaLabel(person)}{:else}{person.count} face{person.count === 1 ? '' : 's'}{/if}
									</span>
								</div>
								<details class="person-actions-menu" use:positionCardMenu>
									<summary aria-label={`More actions for ${personName(person)}`} title="More actions">⋯</summary>
									<div class="control-panel-content">
										<button type="button" class="secondary-action" onclick={(event) => {
											event.currentTarget.closest('details')?.removeAttribute('open');
											openPreview(person);
										}}>Quick preview</button>
										<label>
											Merge into
											<PersonPicker people={personNames} excludeId={person.id} loadSuggestions={() => loadMergeSuggestions(person.id)} label={`Merge ${personName(person)} into another person`} placeholder="Choose a person" bind:value={mergeDrafts[person.id]} onpick={(target) => (mergeTargets[person.id] = target.id)} />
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
					<button class="load-more" type="button" disabled={loading || loadingMore || savingReview} onclick={() => loadPeople(false)} use:autoLoadMore>
						{loadingMore ? 'Loading…' : 'Load more people'}
					</button>
				{/if}
			{/if}
		{/if}
		{#if showTop}
			<button type="button" class="back-to-top" aria-label="Back to top" onclick={() => window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })}>↑</button>
		{/if}
	</main>

	{#if toastMessage}
		<div class="people-toast" class:error={toastIsError} role="status" aria-live="polite">{toastMessage}</div>
	{/if}

	<MergePreviewDialog bind:this={mergePreview} onmerged={mergeCompleted} />
</div>

<style>
	.placeholder { aspect-ratio: 1; background: var(--border); border-radius: 13px; margin-bottom: 56px; }
	.placeholder::after { content: ''; display: block; position: relative; top: calc(100% + 12px); width: 60%; height: 12px; border-radius: 6px; background: inherit; }
	.person-card-image-link { overflow: hidden; border-radius: 13px; }
	@media (prefers-reduced-motion: no-preference) {
		.person-card-image-link img { transition: transform 180ms ease; }
		.person-card-image-link:is(:hover, :focus-visible) img { transform: scale(1.035); }
	}
	.back-to-top { font-size: 22px; }
	.selection-bar {
		position: sticky;
		top: var(--top-bar-height);
		z-index: 20;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding: 12px;
		margin-bottom: 12px;
		background: var(--card-bg);
		border: 1px solid var(--border);
		border-radius: 12px;
	}
	.selection-bar strong { margin-right: auto; }
	.pick { display: block; cursor: pointer; }
	.pick img { display: block; }
	.pick input { position: absolute; top: 8px; right: 8px; width: 22px; height: 22px; accent-color: var(--accent); }
	.pick:has(:checked) img { outline: 3px solid var(--accent); outline-offset: -3px; }
	.selecting :is(.person-fav-btn, .rename-btn, .person-actions-menu) { display: none; }

	.people-toolbar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px;
		margin-bottom: 12px;
	}
	.people-toolbar > #search { flex: 1 1 200px; max-width: none; }
	.people-toolbar > .control-panel-content { flex-basis: 100%; }
	@media (max-width: 768px) {
		.people-toolbar > #search { flex-basis: 100%; }
	}
	.density, .groups { display: flex; gap: 3px; }
	.density { padding: 2px; border: 1px solid var(--border); border-radius: 10px; }
	.density button, .groups button, .add-name {
		background: transparent;
		color: var(--muted);
		border: none;
		padding: 8px;
		border-radius: 7px;
	}
	.density svg { display: block; }
	.density button[aria-pressed=true], .density button:hover, .groups button:hover {
		background: var(--border);
		color: var(--text);
	}
	.groups { flex-wrap: wrap; margin-bottom: 12px; }
	.groups button { border-radius: 20px; padding: 8px 12px; }
	.groups button[aria-pressed=true] {
		background: color-mix(in srgb, var(--accent) 14%, transparent);
		color: color-mix(in srgb, var(--accent) 65%, var(--text));
	}
	.persons-grid {
		--size: 184px;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--size)), 1fr));
		gap: 20px 14px;
	}
	.persons-grid[data-density=Compact] { --size: 142px; }
	.persons-grid[data-density=Large] { --size: 260px; }
	@media (max-width: 480px) {
		.persons-grid[data-density=Comfortable] { --size: 145px; }
		.persons-grid[data-density=Compact] { --size: 100px; gap: 14px 8px; }
		.groups button { padding: 8px; }
	}
	.person-card { background: transparent; border: 0; padding: 0; gap: 0; min-width: 0; }
	.person-card img { border-radius: 13px; }
	.person-card .name-row { margin-top: 4px; min-height: 30px; flex-wrap: wrap; }
	.person-card .name-row input { flex-basis: 100%; }
	.person-card-name, .add-name { font-size: 15px; font-weight: 600; padding: 0; }
	.person-card .name-row .rename-btn, .person-card .person-actions-menu summary {
		width: 30px;
		height: 30px;
		min-height: 0;
		min-width: 0;
		background: transparent;
		color: var(--muted);
		border: 0;
		padding: 0;
	}
	.person-meta { font-size: 12px; }
	.person-card-footer { margin-top: -3px; }
	.person-fav-btn { right: 8px; top: 8px; width: 32px; height: 32px; font-size: 20px; }
	.review-flag {
		position: absolute;
		top: 8px;
		left: 8px;
		background: #ffefc7;
		color: #824000;
		font-size: 11px;
		font-weight: 600;
		border-radius: 6px;
		padding: 4px 7px;
		pointer-events: none;
	}
	.person-card:has(.review-flag) > :global(.vault-badge) { top: 38px; left: 8px; }
	@media (hover: hover) and (pointer: fine) {
		.person-card:not(:hover, :focus-within) :is(.rename-btn, .person-fav-btn[aria-pressed=false], .person-actions-menu:not([open]) summary) { opacity: 0; }
	}
	dialog {
		width: min(400px, 92vw);
		background: var(--card-bg);
		color: var(--text);
		border: 1px solid var(--border);
		border-radius: 16px;
	}
	dialog::backdrop { background: #000a; }
	dialog img { width: 100%; max-height: 55vh; object-fit: contain; border-radius: 10px; }
	dialog a { color: var(--text); margin-right: 16px; }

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
</style>
