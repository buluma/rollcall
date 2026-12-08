<script>
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { navigating } from '$app/state';
	import { getContext, onMount, tick } from 'svelte';
	import MergePreviewDialog from '#lib/MergePreviewDialog.svelte';
	import ActiveFilters from '#lib/ActiveFilters.svelte';
	import { activePills, PEOPLE_PILLS, resetPill } from '#lib/filter-pills.js';
	import { filterParamsPresent, filtersFromParams, filtersToParams, PEOPLE_URL_FILTERS, urlWithFilters } from '#lib/url-filters.js';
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

	/**
	 * @typedef {object} PersonCard
	 * @property {string} id
	 * @property {string} [name]
	 * @property {number} count Faces in this person; the persons list always sends it.
	 * @property {number} [confidence]
	 * @property {string} [faceUrl]
	 * @property {boolean} [favorite]
	 */
	/** @typedef {{id: string, name?: string}} PersonName */
	/** @typedef {{search: string, hideSingles: boolean, favoritesOnly: boolean, sort: string, date: string}} PeopleFilters */
	/** @typedef {Record<string, unknown> & {personOrder?: unknown, scrollY?: unknown}} BrowseContext */

	const PAGE_SIZE = 60;
	// Session-scoped browse context shared with the legacy page and the person
	// page, which reads personOrder for prev/next. Opening a person and coming
	// back returns to the same grid; a new browser session starts at defaults.
	const BROWSE_CONTEXT_KEY = 'rollcall-browse-context-v1';
	const SORT_VALUES = ['', 'count', 'latest'];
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
	let apiOnline = $state(false);

	/** @type {PeopleFilters} */
	let filters = $state({ search: '', hideSingles: true, favoritesOnly: false, sort: 'count', date: '' });
	let filterPanelOpen = $state(false);
	/** @type {PersonCard[]} */
	let people = $state([]);
	let peopleTotal = $state(0);
	let peopleOffset = $state(0);
	let loading = $state(false);
	let loadingMore = $state(false);
	let pageError = $state('');
	let toastMessage = $state('');
	let editingPersonId = $state('');
	/** @type {Record<string, string>} */
	let renameDrafts = $state({});
	/** @type {Record<string, string>} */
	let mergeDrafts = $state({});
	/** @type {PersonName[]} */
	let personNames = $state([]);
	/** @type {MergePreviewDialog} */
	let mergePreview;
	let listRequestId = 0;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let searchTimer;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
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
			let label = (counts.get(name) || 0) > 1 ? `${name} (${person.id.slice(-6)})` : name;
			while (used.has(label)) label = `${label} (${person.id})`;
			used.add(label);
			return { id: person.id, label };
		});
	});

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
			search: typeof saved.searchTerm === 'string' ? saved.searchTerm : filters.search,
			hideSingles: typeof saved.hideSingles === 'boolean' ? saved.hideSingles : filters.hideSingles,
			favoritesOnly: typeof saved.favoritesOnly === 'boolean' ? saved.favoritesOnly : filters.favoritesOnly,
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
		void goto(next, { replace: true, reset: false });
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
		const params = to.url.searchParams;
		// Our own URL sync, or a link to what is already showing.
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
				if (entries[entries.length - 1].isIntersecting && !restoring && !loading && !loadingMore && peopleOffset < peopleTotal) void loadPeople(false);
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
		apiOnline = true;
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
			/** @type {{persons?: PersonCard[], total?: number}} */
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
		filters.search = event.currentTarget.value;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => loadPeople(true), 300);
	}

	function clearFilters() {
		clearTimeout(searchTimer);
		filters = { search: '', hideSingles: false, favoritesOnly: false, sort: 'count', date: '' };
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
		renameDrafts[person.id] = person.name || '';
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
			people = people.map((item) => (item.id === person.id ? { ...item, name } : item));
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
		const selection = mergeChoices.find((item) => item.label === mergeDrafts[source.id]);
		if (!selection || selection.id === source.id) {
			notify('Choose another person from the suggestions.', true);
			return;
		}
		void mergePreview.open(source.id, selection.id);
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

	async function signOut() {
		try {
			if (auth.via === 'token') clearStoredToken();
			else await passwordLogout();
			auth = { loading: false, ...(await getAuthStatus()) };
			people = [];
			personNames = [];
			if (!auth.configured) await loadPeople(true);
		} catch (error) {
			notify(/** @type {Error} */ (error).message || 'Could not sign out.', true);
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

	function dateFilterActive() {
		return filters.search.trim() || filters.hideSingles || filters.favoritesOnly || filters.date;
	}
</script>

<svelte:window onrollcall-media-changed={mediaChanged} onpagehide={saveBrowseState} />
<svelte:document onkeydown={closeCardMenus} onclick={closeCardMenus} />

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
			<ActiveFilters id="people-active-filters" pills={activeFilters} onRemove={removeFilter} onClear={clearFilters} />

			{#if pageError}
				<p class="empty-state error-state" role="alert">Could not load people: {pageError}</p>
			{:else if loading && people.length === 0}
				<p class="empty-state" role="status">Loading people…</p>
			{:else if people.length === 0}
				<p class="empty-state" role="status">
					{dateFilterActive() ? 'No people match the current filters.' : 'No people yet. Add media to your Library to get started.'}
				</p>
				<div class="empty-state-actions">
					<button type="button" class="primary-action" onclick={() => goto('/library')}>Open Library</button>
					{#if filters.search.trim() || filters.hideSingles || filters.favoritesOnly || filters.date}
						<button type="button" onclick={clearFilters}>Clear filters</button>
					{/if}
				</div>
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
								<details class="person-actions-menu" use:positionCardMenu>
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
					<button class="load-more" type="button" disabled={loadingMore} onclick={() => loadPeople(false)} use:autoLoadMore>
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

	<MergePreviewDialog bind:this={mergePreview} onmerged={mergeCompleted} />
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
