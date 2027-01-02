<script>
	import { onMount, tick, untrack } from 'svelte';
	import { closeViewer, viewer } from '#lib/media-viewer.svelte.js';
	import { requestJson } from '#lib/rollcall-api.js';
	import MediaMeta from '#lib/MediaMeta.svelte';
	import VideoTimeline from '#lib/VideoTimeline.svelte';
	import MomentCapture from '#lib/MomentCapture.svelte';
	import PhotoSetPanel from '#lib/PhotoSetPanel.svelte';
	import AddPerson from '#lib/AddPerson.svelte';
	import { videoRange } from '#lib/video-range.js';
	import { rememberPosition } from '#lib/watch-position.js';
	import { formatClock } from '#lib/moment-albums.js';
	import { seekByArrow, seekByDigit } from '#lib/video-seek-keys.js';
	import { canSendToTelegram, fetchTelegramStatus, sendSummary, sendToTelegram, telegramErrorText } from '#lib/telegram.js';

	// Full-screen media viewer ported from public/lightbox.js. It keeps that
	// file's markup and classes (.lightbox, .lightbox-stage, …) so app.css
	// applies unchanged, and so checks elsewhere for an open viewer
	// (`.lightbox:not([hidden])`) keep working.

	let root = $state();
	let stage = $state();
	let closeButton = $state();
	let fullscreen = $state(false);
	// Restored on close, so focus returns to whatever opened the viewer.
	/** @type {Element | null} */
	let previouslyFocused = null;

	const file = $derived(viewer.open ? viewer.files[viewer.index] || null : null);
	// MediaMeta reads each field optionally, so a ViewerFile's partial metadata is enough.
	const metaFile = $derived(/** @type {import('#lib/rollcall-api.js').MediaFile} */ (file));
	const count = $derived(viewer.files.length);
	const isVideo = $derived(file?.type === 'video');
	const filename = $derived(file ? decodeName(file.url) : '');
	const announcement = $derived(file ? `${isVideo ? 'Video' : 'Image'} ${viewer.index + 1} of ${count}: ${filename}` : '');

	/** @param {string} url */
	function decodeName(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	/** @param {number} step */
	function navigate(step) {
		const next = viewer.index + step;
		if (next >= 0 && next < viewer.files.length) viewer.index = next;
	}

	const SPEEDS = [0.5, 1, 1.5, 2];
	let mediaRevision = $state(0);
	const itemKey = $derived(file ? `${viewer.session}:${viewer.index}:${file.url}:${file.sha256 || file.uploadedAt || file.createdAt || ''}` : '');
	const isImage = $derived(Boolean(file) && !isVideo);
	// Per-item view state, reset whenever the shown item changes: a new
	// file's own dimensions make the previous zoom meaningless.
	let actualSize = $state(false);
	let zoom = $state(1);
	let speed = $state(1);
	let zoomMessage = $state('');
	// The "Save a moment" panel (RC-76) belongs to one video, so it closes on
	// every item change. It shares the info panel's slot: opening one closes
	// the other.
	let momentOpen = $state(false);
	// The "Make photo set" panel shares that slot and closes the same way.
	let photoSetOpen = $state(false);
	// Opened by the page to show a set, not by the user to make one.
	let photoSetExisting = $state(false);
	// Where this video goes on from, while that is offered to be undone (RC-197).
	let resumedAt = $state(/** @type {number | null} */ (null));
	// Per-open state.
	let metaOpen = $state(false);
	let deleteInFlight = $state(false);
	// The page owns favorites; bumped after a toggle so the star re-reads it.
	let favoriteTick = $state(0);
	// Persons for the item the info panel last loaded, keyed by itemKey.
	/** @typedef {{id: string, slug?: string | null, name?: string, linked?: boolean}} FilePerson */
	/** @type {{key: string, persons: FilePerson[]} | null} */
	let faces = $state(null);

	$effect(() => {
		void itemKey;
		actualSize = false;
		zoom = 1;
		speed = 1;
		zoomMessage = '';
		momentOpen = false;
		resumedAt = null;
		photoSetOpen = photoSetExisting = Boolean(viewer.options.photoSet);
	});
	$effect(() => {
		void viewer.session;
		metaOpen = false;
		deleteInFlight = false;
	});

	const favoriteOptions = $derived(viewer.options.favorite || null);
	const deleteOptions = $derived(viewer.options.delete || null);
	const reverseSearch = $derived(typeof viewer.options.onReverseSearch === 'function' ? viewer.options.onReverseSearch : null);
	const favorite = $derived(favoriteOptions && file ? (void favoriteTick, Boolean(favoriteOptions.isFavorite(file.url))) : null);

	async function toggleFavorite() {
		const current = file;
		const options = favoriteOptions;
		if (!current || !options) return;
		await options.onToggleFavorite(current.url);
		favoriteTick += 1;
	}

	// The page's own onDelete confirms and deletes, resolving true only once
	// the file is gone; the viewer then drops it from its copy of the list.
	async function deleteCurrent() {
		const current = file;
		const options = deleteOptions;
		const session = viewer.session;
		if (!current || !options || deleteInFlight) return;
		deleteInFlight = true;
		let deleted = false;
		try {
			deleted = await options.onDelete(current.url);
		} finally {
			if (session === viewer.session) deleteInFlight = false;
		}
		// The viewer was closed or reopened on another list while the
		// confirm or request was pending; that list isn't this one.
		if (!deleted || session !== viewer.session || !viewer.open) return;
		// By identity, since the user may have navigated meanwhile.
		const removeAt = viewer.files.indexOf(current);
		if (removeAt === -1) return;
		viewer.files.splice(removeAt, 1);
		if (!viewer.files.length) {
			closeViewer();
			return;
		}
		if (removeAt < viewer.index) viewer.index -= 1;
		else if (viewer.index >= viewer.files.length) viewer.index = viewer.files.length - 1;
	}

	// Send to Telegram (RC-114): offered once the server has a signed-in session.
	let telegramReady = $state(false);
	let telegramBusy = $state(false);
	let telegramStatus = $state('');
	// Asked each time the viewer opens, not on mount: the viewer is always mounted, even before sign-in.
	$effect(() => {
		void viewer.session;
		telegramStatus = '';
		if (!viewer.open) return;
		fetchTelegramStatus().then((status) => (telegramReady = canSendToTelegram(status)));
	});
	$effect(() => {
		void itemKey;
		telegramStatus = '';
	});

	async function sendCurrentToTelegram() {
		const current = file;
		if (!current || telegramBusy) return;
		telegramBusy = true;
		try {
			const result = await sendToTelegram([current.url]);
			if (current === file) telegramStatus = sendSummary(result);
		} catch (error) {
			if (current === file) telegramStatus = telegramErrorText(error);
		} finally {
			telegramBusy = false;
		}
	}

	function searchSimilar() {
		const current = file;
		const handler = reverseSearch;
		if (!current || current.type !== 'image' || !handler) return;
		closeViewer();
		handler(current);
	}

	function toggleActualSize() {
		if (!isImage) return;
		zoom = 1;
		actualSize = !actualSize;
	}

	/** @param {number} next */
	function setZoom(next) {
		if (!isImage) return;
		zoom = Math.max(0.5, Math.min(3, next));
		actualSize = false;
		zoomMessage = `Zoom ${Math.round(zoom * 100)} percent`;
	}

	function toggleMeta() {
		metaOpen = !metaOpen;
		if (metaOpen) momentOpen = photoSetOpen = false;
	}

	function toggleMoment() {
		momentOpen = !momentOpen;
		if (momentOpen) metaOpen = photoSetOpen = false;
	}

	function togglePhotoSet() {
		photoSetOpen = !photoSetOpen;
		photoSetExisting = false;
		if (photoSetOpen) metaOpen = momentOpen = false;
	}

	function cycleSpeed() {
		speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
		const video = stage?.querySelector('video');
		if (video) video.playbackRate = speed;
	}

	// The info panel loads its own person links on demand.
	$effect(() => {
		if (!metaOpen || !file) return;
		const key = itemKey;
		const url = file.url;
		if (untrack(() => faces?.key) === key) return;
		faces = { key, persons: [] };
		void loadFaces(key, url);
	});

	/** @param {string} key @param {string} url */
	async function loadFaces(key, url) {
		try {
			/** @type {{persons?: FilePerson[]} | null} */
			const data = await requestJson(`/api/media/media-faces?url=${encodeURIComponent(url)}`);
			if (untrack(() => faces?.key) === key) faces = { key, persons: data?.persons || [] };
		} catch {
			// Best effort: the rest of the panel is useful without it.
		}
	}

	/** @type {Record<string, string>} */
	const METHODS = { upload: 'Upload', download: 'Download', filesystem: 'Filesystem discovery', 'photo-set': 'Photo set from a video' };
	/** @param {import('#lib/media-viewer.svelte.js').ViewerFile} item */
	function provenanceRows(item) {
		/** @type {Partial<import('#lib/rollcall-api.js').MediaProvenance>} */
		const provenance = item.provenance || {};
		return [
			provenance.arrivedAt
				? `Arrival: ${new Date(provenance.arrivedAt * 1000).toLocaleString()}${provenance.arrivalBasis === 'discovered' ? ' (first discovered)' : provenance.arrivalBasis === 'estimated' ? ' (estimated from file date)' : ''}`
				: 'Arrival date unknown',
			`Method: ${METHODS[/** @type {string} */ (provenance.method)] || 'Unknown'}`,
			provenance.sourceAccount && `Source account: ${provenance.sourceAccount}`,
			(provenance.originalName || item.originalName) && `Original filename: ${provenance.originalName || item.originalName}`,
			provenance.importJobId && `Import ID: ${provenance.importJobId}`
		].filter(Boolean);
	}

	// Open/close side effects, re-run for every open (session) so reopening
	// while open behaves like a fresh open.
	$effect(() => {
		if (!viewer.open) return;
		void viewer.session;
		previouslyFocused = document.activeElement;
		document.body.style.overflow = 'hidden';
		void tick().then(() => closeButton?.focus());
		return () => {
			// Every close path (×, backdrop, Escape) leaves fullscreen too.
			if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
			document.body.style.overflow = '';
			const target = previouslyFocused;
			previouslyFocused = null;
			if (target && typeof (/** @type {HTMLElement} */ (target)).focus === 'function') /** @type {HTMLElement} */ (target).focus();
		};
	});

	// Plays a video as it appears, falling back to muted when the browser
	// blocks autoplay with sound (only the opening click is a user gesture,
	// not the auto-advance to the next clip). On leaving it, the clip is
	// stopped and its source released so it doesn't keep downloading. An item
	// with startTime/endTime opens at that moment and pauses at its end.
	/** @param {HTMLVideoElement} video @param {import('#lib/media-viewer.svelte.js').ViewerFile} item */
	function playback(video, item) {
		let live = true;
		// A moment album playing in order moves on when a moment's range ends.
		const range = videoRange(video, item, () => {
			if (live && viewer.options.playThrough) navigate(1);
		});
		// One that is opened at a moment stays there, and does not change where the
		// whole video was left.
		const position = item.startTime == null && item.endTime == null ? rememberPosition(video, {
			load: async () => (await requestJson(`/api/media/watch-position?url=${encodeURIComponent(item.url)}`)).position,
			save: (at, duration) => void savePosition(item.url, at, duration),
			onResume: (at) => (resumedAt = at)
		}) : null;
		const leaving = () => position?.keep();
		window.addEventListener('pagehide', leaving);
		video.play()?.catch?.(() => {
			if (!live) return;
			video.muted = true;
			video.play()?.catch?.(() => {});
		});
		return {
			destroy() {
				live = false;
				window.removeEventListener('pagehide', leaving);
				position?.destroy();
				range.destroy();
				video.pause();
				video.removeAttribute('src');
				video.load();
			}
		};
	}

	/** @param {string} url @param {number} position @param {number} duration */
	async function savePosition(url, position, duration) {
		try {
			const saved = await requestJson('/api/media/watch-position', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url, position, duration }),
				// It may be the last thing this page does.
				keepalive: true
			});
			// A list of unwatched videos leaves it out now.
			if (saved.finished) window.dispatchEvent(new Event('rollcall-video-finished'));
		} catch {
			// The next save may work, and watching goes on without it.
		}
	}

	function startOver() {
		const video = stage?.querySelector('video');
		resumedAt = null;
		if (!video) return;
		video.currentTime = 0;
		video.play()?.catch?.(() => {});
		closeButton?.focus();
	}

	// Long enough to read and use, and then out of the way.
	$effect(() => {
		if (resumedAt === null) return;
		const timer = setTimeout(() => (resumedAt = null), 12_000);
		return () => clearTimeout(timer);
	});

	function togglePlay() {
		const video = stage?.querySelector('video');
		if (!video) return;
		if (video.paused) video.play()?.catch?.(() => {});
		else video.pause();
	}

	function toggleFullscreen() {
		if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
		else root?.requestFullscreen?.().catch(() => {});
	}

	function focusable() {
		return [...root.querySelectorAll('button, a[href], video')].filter((el) => !el.disabled && !el.closest('[hidden]'));
	}

	// Capture phase: a video in its own native fullscreen consumes Escape
	// before a bubbling listener would see it, which left the viewer looking
	// stuck after one press.
	/** @param {KeyboardEvent} event */
	function onKeydown(event) {
		if (!viewer.open) return;
		if (event.key === 'Escape') {
			// An open person list takes Escape for itself.
			if (/** @type {Element | null} */ (event.target)?.matches?.('[role="combobox"][aria-expanded="true"]')) return;
			closeViewer();
			return;
		}
		// Typing in the moment panel's fields must not page, play or favorite.
		const typing = /** @type {Element | null} */ (event.target)?.closest?.('input, textarea, select');
		// The seek bar is an input too, but takes no digits, so they still work after dragging it.
		if ((!typing || typing.matches('.timeline input[type="range"]')) && seekByDigit(event, stage?.querySelector('video'))) {
			event.preventDefault();
			return;
		}
		if (typing && event.key !== 'Tab') return;
		// On a video the arrows seek and never change media, even before it has
		// loaded enough to seek; p and n still do.
		if (isVideo && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
			// Stops a focused video's own controls from seeking a second time.
			if (seekByArrow(event, stage?.querySelector('video'))) event.preventDefault();
			return;
		}
		if (event.key === 'ArrowLeft' || event.key === 'p') {
			navigate(-1);
			return;
		}
		if (event.key === 'ArrowRight' || event.key === 'n') {
			navigate(1);
			return;
		}
		if (event.key === 'Tab') {
			const items = focusable();
			if (!items.length) return;
			const first = items[0];
			const last = items[items.length - 1];
			if (event.shiftKey && document.activeElement === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && document.activeElement === last) {
				event.preventDefault();
				first.focus();
			}
			return;
		}
		// Space on a focused viewer button activates that button instead.
		if (event.key === ' ' && document.activeElement?.closest?.('.lightbox') && document.activeElement.matches('button, a')) return;
		if ((event.key === ' ' || event.key === 'k') && isVideo) {
			event.preventDefault();
			togglePlay();
			return;
		}
		if (event.key === 'f' && favoriteOptions) void toggleFavorite();
		else if (event.key === 'i') toggleMeta();
		else if (event.key === 'd' && deleteOptions) void deleteCurrent();
	}

	onMount(() => {
		const fullscreenChanged = () => {
			fullscreen = Boolean(root) && document.fullscreenElement === root;
			// Entering fullscreen is async: a close that lands first finds
			// nothing to exit, so leave fullscreen if it arrives after closing.
			if (fullscreen && !viewer.open) document.exitFullscreen().catch(() => {});
		};
		function locked() {
			closeViewer();
			faces = null;
			viewer.files = [];
			viewer.options = {};
		}
		function mediaChanged() {
			if (isVideo) mediaRevision++;
		}
		window.addEventListener('rollcall-vault-locked', locked);
		window.addEventListener('rollcall-media-changed', mediaChanged);
		document.addEventListener('keydown', onKeydown, { capture: true });
		document.addEventListener('fullscreenchange', fullscreenChanged);
		return () => {
			window.removeEventListener('rollcall-vault-locked', locked);
			window.removeEventListener('rollcall-media-changed', mediaChanged);
			document.removeEventListener('keydown', onKeydown, { capture: true });
			document.removeEventListener('fullscreenchange', fullscreenChanged);
			closeViewer();
		};
	});
</script>

<!-- The backdrop click is a mouse shortcut for closing; keyboard users close
     with Escape (handled document-wide above) and Tab stays inside. -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
	class="lightbox"
	role="dialog"
	aria-modal="true"
	aria-label="Media viewer"
	tabindex="-1"
	hidden={!file}
	class:has-meta={metaOpen || momentOpen || photoSetOpen}
	class:has-photo-set={photoSetOpen}
	bind:this={root}
	onclick={(event) => { if (event.target === root || event.target === stage) closeViewer(); }}
>
	{#if count > 1}<button type="button" class="lightbox-nav lightbox-prev" aria-label="Previous" disabled={viewer.index <= 0} onclick={() => navigate(-1)}>‹</button>{/if}
	<div class="lightbox-stage" class:timeline-stage={isVideo} class:is-actual-size={actualSize} class:is-zoomed={zoom !== 1} bind:this={stage}>
		{#if file}
			{#key itemKey}
				{#if isVideo}
					<!-- svelte-ignore a11y_media_has_caption -->
					<video class="lightbox-media" src={file.url} poster={file.coverUrl || undefined} controls playsinline use:playback={file} onended={() => { if (!photoSetOpen) navigate(1); }}></video>
					{#key mediaRevision}
						<VideoTimeline url={file.url} getVideo={() => stage.querySelector('video')} capture={() => { metaOpen = photoSetOpen = false; momentOpen = true; }} />
					{/key}
				{:else}
					<img class="lightbox-media" src={file.url} alt={file.url} style:width={zoom === 1 ? null : `${zoom * 100}%`} />
				{/if}
			{/key}
		{/if}
	</div>
	{#if count > 1}<button type="button" class="lightbox-nav lightbox-next" aria-label="Next" disabled={viewer.index >= count - 1} onclick={() => navigate(1)}>›</button>{/if}
	<div class="lightbox-counter" hidden={count <= 1}>{viewer.index + 1} / {count}</div>
	<div class="lightbox-actions">
		{#if favorite !== null}
			<button type="button" class="lightbox-action-btn lightbox-fav" aria-pressed={favorite} aria-label={favorite ? 'Remove from favorites' : 'Add to favorites'} onclick={toggleFavorite}>{favorite ? '★' : '☆'}</button>
		{/if}
		{#if file}
			<button type="button" class="lightbox-action-btn lightbox-info" aria-pressed={metaOpen} aria-label={metaOpen ? 'Hide details' : 'Show details'} onclick={toggleMeta}>ⓘ</button>
		{/if}
		{#if file}
			<a class="lightbox-action-btn lightbox-download" href={file.url} download={filename} aria-label="Download" title="Download">⬇</a>
			<a class="lightbox-action-btn lightbox-source" href={file.sourceUrl || file.url} target="_blank" rel="noopener noreferrer" aria-label="Open original or source" title="Open original or source">↗</a>
			<!-- Client-side navigation keeps the page, so close before revealing. -->
			<a class="lightbox-action-btn lightbox-reveal" href={`/library?reveal=${encodeURIComponent(file.url)}`} aria-label="Reveal in Library" title="Reveal in Library" onclick={closeViewer}>⌖</a>
			<a class="lightbox-action-btn lightbox-more-like-this" href={`/similar?url=${encodeURIComponent(file.url)}`} aria-label="More like this" title="More like this" onclick={closeViewer}>≈</a>
			{#if file.music?.id}<a class="lightbox-action-btn lightbox-same-sound" href={`/sound?url=${encodeURIComponent(file.url)}`} aria-label="Same sound" title={`Same sound: ${file.music.title || 'unknown title'}`} onclick={closeViewer}>♫</a>{/if}
			{#if isVideo}<button type="button" class="lightbox-action-btn lightbox-moment-toggle" aria-pressed={momentOpen} aria-label={momentOpen ? 'Close moment panel' : 'Save a moment'} title="Save a moment" onclick={toggleMoment}>✂</button>{/if}
			{#if isVideo}<button type="button" class="lightbox-action-btn lightbox-photo-set-toggle" aria-pressed={photoSetOpen} aria-label={photoSetOpen ? 'Close photo set' : 'Make photo set'} title="Make photo set" onclick={togglePhotoSet}>▦</button>{/if}
			{#if reverseSearch && file.type === 'image'}<button type="button" class="lightbox-action-btn lightbox-reverse-search" aria-label="Find similar images" title="Find similar images" onclick={searchSimilar}>⌕</button>{/if}
			{#if telegramReady}<button type="button" class="lightbox-action-btn lightbox-telegram" aria-label="Send to Telegram" title="Send to Telegram" disabled={telegramBusy} onclick={sendCurrentToTelegram}>✈</button>{/if}
			{#if deleteOptions}<button type="button" class="lightbox-action-btn lightbox-delete is-danger" aria-label="Delete media" title="Delete media" disabled={deleteInFlight} onclick={deleteCurrent}>⌫</button>{/if}
			{#if isImage}
				<button type="button" class="lightbox-action-btn lightbox-zoom-out" aria-label="Zoom out" title="Zoom out" disabled={zoom <= 0.5} onclick={() => setZoom(zoom - 0.25)}>−</button>
				<button type="button" class="lightbox-action-btn lightbox-fit" aria-pressed={actualSize} aria-label={actualSize ? 'Fit to screen' : 'Actual size'} title={actualSize ? 'Fit to screen' : 'Actual size'} onclick={toggleActualSize}>⤢</button>
				<button type="button" class="lightbox-action-btn lightbox-zoom-in" aria-label="Zoom in" title="Zoom in" disabled={zoom >= 3} onclick={() => setZoom(zoom + 0.25)}>+</button>
			{/if}
			{#if isVideo}<button type="button" class="lightbox-action-btn lightbox-speed" aria-label={`Playback speed ${speed} times`} title="Change playback speed" onclick={cycleSpeed}>{speed}×</button>{/if}
			<button type="button" class="lightbox-action-btn lightbox-fullscreen" aria-pressed={fullscreen} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} onclick={toggleFullscreen}>⛶</button>
		{/if}
		<button type="button" class="lightbox-action-btn lightbox-hide" aria-label="Hide page" title="Hide page (`)" onclick={() => window.dispatchEvent(new Event('rollcall-hide'))}>◼</button>
		<button type="button" class="lightbox-action-btn lightbox-close" aria-label="Close" bind:this={closeButton} onclick={closeViewer}>×</button>
	</div>
	<div class="sr-only" aria-live="polite">{zoomMessage || announcement}</div>
	{#if file && isVideo && resumedAt !== null}<div class="lightbox-resumed" role="status">Continuing from {formatClock(Math.floor(resumedAt))} <button type="button" onclick={startOver}>Start over</button></div>{/if}
	{#if telegramStatus}<p class="lightbox-telegram-status" role="status">{telegramStatus}</p>{/if}
	{#if file && isVideo && momentOpen}
		{#key itemKey}<div class="lightbox-meta lightbox-moment"><MomentCapture {file} getVideo={() => stage?.querySelector('video')} /></div>{/key}
	{/if}
	{#if file && isVideo && photoSetOpen}
		{#key itemKey}<div class="lightbox-meta lightbox-photo-set"><PhotoSetPanel {file} existingOnly={photoSetExisting} close={() => (photoSetOpen = false)} /></div>{/key}
	{/if}
	<div class="lightbox-meta" hidden={!metaOpen}>
		{#if file && metaOpen}
			{#if file.detailsMissing}<p>Details could not be loaded.</p>{:else}<MediaMeta file={metaFile} />{/if}
			{#if file.sourceUrl}<a class="lightbox-meta-source" href={file.sourceUrl} target="_blank" rel="noopener noreferrer">View on TikTok ↗</a>{/if}
			{#if !file.detailsMissing}
				<section class="lightbox-meta-provenance">
					<div class="lightbox-meta-heading">Import details</div>
					{#each provenanceRows(file) as row (row)}<div>{row}</div>{/each}
				</section>
			{/if}
			<div class="lightbox-meta-faces">
				{#if faces?.key === itemKey && faces.persons.length}
					<div class="lightbox-meta-heading">People in this file</div>
					<div class="lightbox-meta-face-chips">
						<!-- Client-side navigation keeps the page, so close first. -->
						{#each faces.persons as person (person.id)}<a class="tag-chip" href={`/person/${encodeURIComponent(person.slug || person.id)}`} onclick={closeViewer}>{person.name || 'Unnamed'}</a>{/each}
					</div>
				{/if}
			</div>
			{#if file.vaultId}
				{@const url = file.url}
				{@const key = itemKey}
				{#key key}<AddPerson {url} persons={faces?.key === key ? faces.persons : []} onchange={() => loadFaces(key, url)} />{/key}
			{/if}
		{/if}
	</div>
</div>

<style>
	.timeline-stage { flex-direction: column; gap: 8px; }
	.timeline-stage video { min-height: 0; }
	.lightbox-resumed { position: absolute; top: 72px; left: 50%; transform: translateX(-50%); z-index: 2; display: flex; align-items: center; gap: 12px; max-width: calc(100% - 32px); padding: 6px 6px 6px 14px; border-radius: 999px; background: rgba(0, 0, 0, 0.75); color: #fff; font-size: 13px; }
</style>
