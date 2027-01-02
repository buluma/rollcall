<script>
	import { onMount, tick, untrack } from 'svelte';
	import { ApiError, fetchMediaDetails, fetchSlideshow, getAuthStatus, getStoredToken, passwordLogin, requestJson, setStoredToken } from '#lib/rollcall-api.js';
	import MediaMeta from '#lib/MediaMeta.svelte';
	import { hasMediaMeta } from '#lib/media-format.js';
	import { upcomingSlides } from '#lib/slideshow.js';
	import { seekByDigit } from '#lib/video-seek-keys.js';

	/** @typedef {import('#lib/slideshow.js').Slide} SlideshowFile */
	/** @typedef {import('#lib/rollcall-api.js').MediaFile} MediaFile */

	// Slides loaded before they are shown: the pictures of the next two, and
	// captions a little further ahead because they are cheap.
	const IMAGES_AHEAD = 2, CAPTIONS_AHEAD = 5;
	const VIDEO_TIMEOUT = 15000, INTERVALS = [3000, 5000, 8000, 12000];
	const BROWSE_KEY = 'rollcall-browse-context-v1';
	let auth = $state({ loading: true, configured: false, authenticated: false });
	let authRequired = $state(false), authError = $state(''), authBusy = $state(false), password = $state(''), token = $state('');
	// Raw state: these hold the whole library and are only ever replaced.
	/** @type {SlideshowFile[]} */
	let allMedia = $state.raw([]);
	/** @type {Set<string>} */
	let favorites = $state.raw(new Set());
	/** @type {SlideshowFile[]} */
	let media = $state.raw([]);
	/** @type {Record<string, MediaFile>} */
	let captions = $state.raw({});
	let index = $state(0);
	let person = $state(''), type = $state(''), favoritesOnly = $state(false);
	/** Which files play: '' for both, 'unvaulted' for the Library or 'vaulted' for the Vault. */
	let place = $state(''), vaultLocked = $state(false);
	let muted = $state(true), shuffled = $state(false), interval = $state(5000), paused = $state(false), fullscreen = $state(false);
	let loading = $state(false), error = $state(''), current = $derived(media[index] || null);
	let caption = $derived(current ? captions[current.url] : undefined);
	let personOptions = $derived([...new Set(allMedia.map(personLabel))].sort((a, b) => a.localeCompare(b)));
	/** @type {HTMLElement | undefined} */
	let player = $state();
	/** @type {HTMLVideoElement | undefined} */
	let video = $state();
	/** @type {ReturnType<typeof setTimeout> | null | undefined} */
	let displayTimer;
	/** @type {Set<string>} */
	let captionsRequested = new Set();
	/** Kept so the browser holds on to them until their slide. @type {HTMLImageElement[]} */
	let preloaded = [];
	let requestId = 0, itemRevision = 0, mounted = false, pausedForVisibility = false;

	/** @param {SlideshowFile} file */
	function personLabel(file) { return file.person || 'Unknown'; }
	/** @param {string} url */
	function filename(url) { const name = url.split('/').pop() || url; try { return decodeURIComponent(name); } catch { return name; } }
	function readPreferences() {
		try {
			muted = localStorage.getItem('overview-muted') !== 'false';
			shuffled = localStorage.getItem('overview-shuffled') === 'true';
			const stored = Number(localStorage.getItem('overview-interval-ms'));
			interval = INTERVALS.includes(stored) ? stored : 5000;
			const saved = JSON.parse(sessionStorage.getItem(BROWSE_KEY) || '{}');
			if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
				person = typeof saved.overviewPersonFilter === 'string' ? saved.overviewPersonFilter : '';
				type = ['image', 'video'].includes(saved.overviewTypeFilter) ? saved.overviewTypeFilter : '';
				favoritesOnly = Boolean(saved.overviewFavoritesOnly);
				place = ['unvaulted', 'vaulted'].includes(saved.overviewVaultFilter) ? saved.overviewVaultFilter : '';
			}
		} catch { /* Storage is optional. */ }
	}
	function saveFilters() {
		try {
			const saved = JSON.parse(sessionStorage.getItem(BROWSE_KEY) || '{}');
			const previous = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
			sessionStorage.setItem(BROWSE_KEY, JSON.stringify({ ...previous, activeTab: 'overview', overviewPersonFilter: person || null, overviewTypeFilter: type || null, overviewFavoritesOnly: favoritesOnly, overviewVaultFilter: place || null, scrollY: window.scrollY || 0 }));
		} catch { /* Storage is optional. */ }
	}
	/** @param {string} key @param {unknown} value */
	function savePreference(key, value) { try { localStorage.setItem(key, String(value)); } catch { /* Storage is optional. */ } }
	/**
	 * @template T
	 * @param {T[]} items
	 */
	function shuffle(items) {
		const result = [...items];
		for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
		return result;
	}
	function matchingMedia() {
		return allMedia.filter((file) => (!person || personLabel(file) === person) && (!type || file.type === type) && (!favoritesOnly || favorites.has(file.url)) && (!place || Boolean(file.vaulted) === (place === 'vaulted')));
	}
	function applyFilters() {
		const currentUrl = current?.url;
		const filtered = matchingMedia();
		media = shuffled ? shuffle(filtered) : filtered;
		const retained = media.findIndex((file) => file.url === currentUrl);
		index = retained < 0 ? 0 : retained;
		void showCurrent();
	}
	/** @param {unknown} err */
	function handleError(err) {
		if (err instanceof ApiError && err.status === 401) { authRequired = true; return; }
		error = /** @type {{message?: string} | null | undefined} */ (err)?.message || 'Could not load media.';
	}
	async function loadMedia() {
		const id = ++requestId; loading = true; error = '';
		try {
			const [favoriteData, list] = await Promise.all([/** @type {Promise<{favorites?: string[]}>} */ (requestJson('/api/media/favorites')), fetchSlideshow()]);
			if (id !== requestId) return;
			favorites = new Set(favoriteData.favorites); allMedia = list.files; vaultLocked = list.vaultLocked;
			if (person && !allMedia.some((file) => personLabel(file) === person)) person = '';
			applyFilters();
		} catch (err) { if (id === requestId) handleError(err); }
		finally { if (id === requestId) loading = false; }
	}
	/** @param {SlideshowFile[]} slides */
	function preloadImages(slides) {
		preloaded = slides.filter((file) => file.type === 'image').map((file) => {
			const kept = preloaded.find((image) => image.getAttribute('src') === file.url);
			if (kept) return kept;
			const image = new Image(); image.src = file.url; return image;
		});
	}
	/** @param {SlideshowFile[]} slides */
	async function loadCaptions(slides) {
		const requested = captionsRequested;
		const urls = slides.map((file) => file.url).filter((url) => !requested.has(url));
		if (!urls.length) return;
		for (const url of urls) requested.add(url);
		try {
			const { files } = await fetchMediaDetails(urls);
			// Locking the Vault starts a new set, so a late answer can't bring captions back.
			if (requested === captionsRequested) captions = { ...captions, ...Object.fromEntries(files.map((file) => [file.url, file])) };
		} catch {
			// The slide plays without its caption; the next slide change asks again.
			for (const url of urls) requested.delete(url);
		}
	}
	$effect(() => {
		if (!current) return;
		const slides = [current, ...upcomingSlides(media, index, CAPTIONS_AHEAD)];
		untrack(() => { preloadImages(slides.slice(1, 1 + IMAGES_AHEAD)); void loadCaptions(slides); });
	});
	async function initialize() {
		const saved = getStoredToken(); if (saved) setStoredToken(saved);
		try { auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (!authRequired) await loadMedia(); }
		catch (err) { auth = { loading: false, configured: false, authenticated: false }; authRequired = true; authError = /** @type {Error} */ (err).message; }
	}
	/** @param {SubmitEvent} event */
	async function signIn(event) {
		event.preventDefault(); authBusy = true; authError = '';
		try { if (auth.configured) await passwordLogin(password); else setStoredToken(token.trim()); auth = { loading: false, ...(await getAuthStatus()) }; authRequired = Boolean(auth.configured && !auth.authenticated); if (authRequired) throw new Error('Sign-in was not accepted.'); password = ''; token = ''; await loadMedia(); }
		catch (err) { authError = /** @type {Error} */ (err).message || 'Sign-in failed.'; } finally { authBusy = false; }
	}
	function clearTimer() { clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (displayTimer)); displayTimer = null; }
	function scheduleAdvance() {
		clearTimer();
		if (!current || paused || document.hidden) return;
		displayTimer = setTimeout(() => advance(1), current.type === 'video' ? VIDEO_TIMEOUT : interval);
	}
	async function showCurrent() {
		const revision = ++itemRevision; clearTimer();
		if (video) video.pause();
		await tick();
		if (!mounted || revision !== itemRevision || !current) return;
		if (document.hidden && !paused) { pausedForVisibility = true; paused = true; }
		if (current.type === 'video' && video && !paused && !document.hidden) video.play().catch(() => {});
		scheduleAdvance();
	}
	/** @param {number} step */
	function advance(step) { if (!media.length) return; index = (index + step + media.length) % media.length; void showCurrent(); }
	function togglePause() {
		paused = !paused; pausedForVisibility = false;
		if (paused) { clearTimer(); video?.pause(); }
		else { if (current?.type === 'video') video?.play().catch(() => {}); scheduleAdvance(); }
	}
	function toggleMute() { muted = !muted; if (video) video.muted = muted; savePreference('overview-muted', muted); }
	function toggleShuffle() {
		const url = current?.url; shuffled = !shuffled; savePreference('overview-shuffled', shuffled);
		const filtered = matchingMedia();
		media = shuffled ? shuffle(filtered) : filtered; index = Math.max(0, media.findIndex((file) => file.url === url));
	}
	function changeFilters() { saveFilters(); applyFilters(); }
	async function toggleFullscreen() { try { if (document.fullscreenElement === player) await document.exitFullscreen(); else await player?.requestFullscreen(); } catch { /* Fullscreen can be unavailable. */ } }
	/** @param {KeyboardEvent} event */
	function handleKey(event) {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || document.querySelector('dialog[open]') || document.querySelector('.lightbox:not([hidden])')) return;
		const target = event.target;
		if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName))) return;
		if (event.key === ' ' && target instanceof HTMLButtonElement) return;
		if (event.key === 'ArrowLeft' || event.key === 'p') advance(-1);
		else if (event.key === 'ArrowRight' || event.key === 'n') advance(1);
		else if (event.key === ' ' || event.key === 'k') { event.preventDefault(); togglePause(); }
		else if (event.key === 'm') toggleMute();
		else if (event.key === 's') toggleShuffle();
		else if (current?.type === 'video' && seekByDigit(event, video)) event.preventDefault();
	}
	// Hidden pages stay paused after the return until the user plays them.
	function pauseForCover() { paused = true; pausedForVisibility = false; clearTimer(); video?.pause(); }
	onMount(() => {
		mounted = true; readPreferences();
		if (document.documentElement.hasAttribute('data-covered')) pauseForCover();
		window.addEventListener('rollcall-covered', pauseForCover);
		const fullscreenChanged = () => (fullscreen = document.fullscreenElement === player);
		const visibilityChanged = () => {
			if (document.hidden && !paused) { pausedForVisibility = true; paused = true; clearTimer(); video?.pause(); }
			else if (!document.hidden && pausedForVisibility) { pausedForVisibility = false; paused = false; if (current?.type === 'video') video?.play().catch(() => {}); scheduleAdvance(); }
		};
		const locked = () => { requestId++; clearTimer(); video?.pause(); allMedia = []; media = []; index = 0; captions = {}; captionsRequested = new Set(); preloaded = []; void loadMedia(); };
		document.addEventListener('fullscreenchange', fullscreenChanged); document.addEventListener('visibilitychange', visibilityChanged); document.addEventListener('keydown', handleKey); window.addEventListener('rollcall-vault-locked', locked); window.addEventListener('rollcall-media-changed', loadMedia);
		void initialize();
		return () => { mounted = false; requestId++; itemRevision++; clearTimer(); video?.pause(); window.removeEventListener('rollcall-covered', pauseForCover); document.removeEventListener('fullscreenchange', fullscreenChanged); document.removeEventListener('visibilitychange', visibilityChanged); document.removeEventListener('keydown', handleKey); window.removeEventListener('rollcall-vault-locked', locked); window.removeEventListener('rollcall-media-changed', loadMedia); saveFilters(); };
	});
</script>

{#snippet icon(/** @type {string} */ path)}
	<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d={path} /></svg>
{/snippet}

<svelte:head><title>Slideshow · Rollcall</title></svelte:head>
<main>
	{#if auth.loading}<p role="status">Connecting to Rollcall…</p>
	{:else if authRequired}<section class="auth-panel"><h1>Sign in to view Slideshow</h1><form onsubmit={signIn}>{#if auth.configured}<label for="overview-password">App password</label><input id="overview-password" type="password" bind:value={password} required />{:else}<label for="overview-token">API token</label><input id="overview-token" type="password" bind:value={token} required />{/if}{#if authError}<p role="alert">{authError}</p>{/if}<button disabled={authBusy}>Sign in</button></form></section>
	{:else}
		<p class="overview-intro">A hands-off slideshow of your whole library — pause, skip, or shuffle using the controls below.</p>
		<div class="overview-filters" aria-label="Slideshow filters"><select id="overview-person-filter" aria-label="Filter slideshow by person" value={person} onchange={(event) => { person = event.currentTarget.value; changeFilters(); }}><option value="">All people</option>{#each personOptions as label (label)}<option value={label}>{label}</option>{/each}</select><select id="overview-type-filter" aria-label="Filter slideshow by media type" value={type} onchange={(event) => { type = event.currentTarget.value; changeFilters(); }}><option value="">Photos and videos</option><option value="image">Photos</option><option value="video">Videos</option></select><select id="overview-vault-filter" aria-label="Filter slideshow by Library or Vault" value={place} onchange={(event) => { place = event.currentTarget.value; changeFilters(); }}><option value="">Library and Vault</option><option value="unvaulted">Library</option><option value="vaulted">Vault</option></select><label class="checkbox-label"><input id="overview-favorites-filter" type="checkbox" checked={favoritesOnly} onchange={(event) => { favoritesOnly = event.currentTarget.checked; changeFilters(); }} /> Favorites only</label></div>
		{#if error}<p role="alert">Could not load media: {error}</p>{/if}{#if loading}<p role="status">Loading slideshow…</p>{/if}
		<div class="overview-player" id="overview-player" bind:this={player}><div class="overview-media-container media-viewer-stage" id="overview-media-container">
			{#if current?.type === 'video'}<video id="overview-video" src={current.url} muted={muted} playsinline bind:this={video} onended={() => { if (!paused) advance(1); }}></video>{:else if current}<!-- The original: thumbnails are cropped to a small square. --><img id="overview-image" src={current.url} alt={filename(current.url)} />{/if}
			{#if caption && hasMediaMeta(caption)}<div id="overview-caption" class="overview-caption media-viewer-meta"><MediaMeta file={caption} /></div>{/if}
			<button id="overview-prev" type="button" class="overview-nav overview-prev-btn" aria-label="Previous" onclick={() => advance(-1)}>
				{@render icon('M15 5l-7 7 7 7')}
				<span class="control-tip" role="tooltip">Previous slide</span>
			</button>
			<button id="overview-next" type="button" class="overview-nav overview-next-btn" aria-label="Next" onclick={() => advance(1)}>
				{@render icon('M9 5l7 7-7 7')}
				<span class="control-tip" role="tooltip">Next slide</span>
			</button>
		</div>
		<div class="overview-controls">
			<button id="overview-play-btn" type="button" aria-label={paused ? 'Play slideshow' : 'Pause slideshow'} aria-pressed={!paused} onclick={togglePause}>
				{@render icon(paused ? 'M6 3l14 9-14 9z' : 'M8 4v16M16 4v16')}
				<span>{paused ? 'Play' : 'Pause'}</span>
				<span class="control-tip" role="tooltip">{paused ? 'Play slideshow' : 'Pause slideshow'}</span>
			</button>
			<button id="overview-shuffle-btn" type="button" aria-label="Shuffle" aria-pressed={shuffled} class:active={shuffled} onclick={toggleShuffle}>
				{@render icon('M3 6h3c5 0 7 12 12 12h3m-3-3 3 3-3 3M3 18h3c2 0 3-2 4-4m4-4c1-2 2-4 4-4h3m-3-3 3 3-3 3')}
				<span class="control-tip" role="tooltip">{shuffled ? 'Turn shuffle off' : 'Turn shuffle on'}</span>
			</button>
			<button id="overview-mute-btn" type="button" aria-label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted} onclick={toggleMute}>
				{@render icon(muted ? 'M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6' : 'M3 9h4l5-4v14l-5-4H3zM16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14')}
				<span class="control-tip" role="tooltip">{muted ? 'Unmute' : 'Mute'}</span>
			</button>
			<button id="overview-fullscreen-btn" type="button" aria-label={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'} aria-pressed={fullscreen} onclick={toggleFullscreen}>
				{@render icon(fullscreen ? 'M3 8h5V3m8 0v5h5m0 8h-5v5M8 21v-5H3' : 'M8 3H3v5m13-5h5v5m0 8v5h-5M8 21H3v-5')}
				<span class="control-tip" role="tooltip">{fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}</span>
			</button>
			<label class="overview-interval-label">Interval <select id="overview-interval" aria-label="Slideshow interval per image" value={interval} onchange={(event) => { const value = Number(event.currentTarget.value); if (INTERVALS.includes(value)) { interval = value; savePreference('overview-interval-ms', value); } }}>{#each INTERVALS as value (value)}<option value={value}>{value / 1000}s</option>{/each}</select></label><span id="overview-counter">{media.length ? index + 1 : 0} / {media.length}</span></div></div>
		{#if !loading && !media.length && !error}<p id="overview-empty-state" class="empty-state">{#if place === 'vaulted' && vaultLocked}The Vault is locked, so its files can't play. <a href="/vault">Unlock the Vault</a>{:else}{allMedia.length ? 'No media matches the selected slideshow filters.' : 'No media to play yet — add media to your library.'}{/if}</p>{/if}
	{/if}
</main>
<style>
	.auth-panel form { display:grid; gap:10px; }
	.overview-controls button { position:relative; }
	#overview-play-btn { width:auto; min-width:100px; padding:0 16px; gap:8px; font-weight:600; background:var(--accent); border-color:var(--accent); color:white; }
	.control-tip {
		display:none; position:absolute; bottom:calc(100% + 4px); left:50%; transform:translateX(-50%);
		z-index:3; padding:5px 8px; border-radius:5px; background:var(--text); color:var(--bg);
		font-size:12px; font-weight:normal; line-height:1.3; white-space:nowrap; pointer-events:none;
	}
	button:hover .control-tip, button:focus-visible .control-tip { display:block; }
	.overview-prev-btn .control-tip { left:0; transform:none; }
	.overview-next-btn .control-tip { left:auto; right:0; transform:none; }
</style>
