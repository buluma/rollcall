<script>
	// @ts-nocheck
	import { onMount, tick } from 'svelte';
	import { closeViewer, viewer } from '#lib/media-viewer.svelte.js';

	// Full-screen media viewer ported from public/lightbox.js. It keeps that
	// file's markup and classes (.lightbox, .lightbox-stage, …) so app.css
	// applies unchanged, and so checks elsewhere for an open viewer
	// (`.lightbox:not([hidden])`) keep working.

	let root = $state();
	let stage = $state();
	let closeButton = $state();
	let fullscreen = $state(false);
	// Restored on close, so focus returns to whatever opened the viewer.
	let previouslyFocused = null;

	const file = $derived(viewer.open ? viewer.files[viewer.index] || null : null);
	const count = $derived(viewer.files.length);
	const isVideo = $derived(file?.type === 'video');
	const filename = $derived(file ? decodeName(file.url) : '');
	const announcement = $derived(file ? `${isVideo ? 'Video' : 'Image'} ${viewer.index + 1} of ${count}: ${filename}` : '');

	function decodeName(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	function navigate(step) {
		const next = viewer.index + step;
		if (next >= 0 && next < viewer.files.length) viewer.index = next;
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
			if (target && typeof target.focus === 'function') target.focus();
		};
	});

	// Plays a video as it appears, falling back to muted when the browser
	// blocks autoplay with sound (only the opening click is a user gesture,
	// not the auto-advance to the next clip). On leaving it, the clip is
	// stopped and its source released so it doesn't keep downloading.
	function playback(video) {
		let live = true;
		video.play()?.catch?.(() => {
			if (!live) return;
			video.muted = true;
			video.play()?.catch?.(() => {});
		});
		return {
			destroy() {
				live = false;
				video.pause();
				video.removeAttribute('src');
				video.load();
			}
		};
	}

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
	function onKeydown(event) {
		if (!viewer.open) return;
		if (event.key === 'Escape') {
			closeViewer();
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
		}
	}

	onMount(() => {
		const fullscreenChanged = () => (fullscreen = Boolean(root) && document.fullscreenElement === root);
		document.addEventListener('keydown', onKeydown, { capture: true });
		document.addEventListener('fullscreenchange', fullscreenChanged);
		return () => {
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
	bind:this={root}
	onclick={(event) => { if (event.target === root || event.target === stage) closeViewer(); }}
>
	{#if count > 1}<button type="button" class="lightbox-nav lightbox-prev" aria-label="Previous" disabled={viewer.index <= 0} onclick={() => navigate(-1)}>‹</button>{/if}
	<div class="lightbox-stage" bind:this={stage}>
		{#if file}
			{#key `${viewer.session}:${viewer.index}:${file.url}`}
				{#if file.vaultLocked}
					<div class="lightbox-vault-locked" role="status">Vault locked. Unlock the Vault to view this media.</div>
				{:else if isVideo}
					<!-- svelte-ignore a11y_media_has_caption -->
					<video class="lightbox-media" src={file.url} poster={file.coverUrl || undefined} controls playsinline use:playback onended={() => navigate(1)}></video>
				{:else}
					<img class="lightbox-media" src={file.url} alt={file.url} />
				{/if}
			{/key}
		{/if}
	</div>
	{#if count > 1}<button type="button" class="lightbox-nav lightbox-next" aria-label="Next" disabled={viewer.index >= count - 1} onclick={() => navigate(1)}>›</button>{/if}
	<div class="lightbox-counter" hidden={count <= 1}>{viewer.index + 1} / {count}</div>
	<div class="lightbox-actions">
		{#if file && !file.vaultLocked}
			<a class="lightbox-action-btn lightbox-download" href={file.url} download={filename} aria-label="Download" title="Download">⬇</a>
			<a class="lightbox-action-btn lightbox-source" href={file.sourceUrl || file.url} target="_blank" rel="noopener noreferrer" aria-label="Open original or source" title="Open original or source">↗</a>
			<!-- Client-side navigation keeps the page, so close before revealing. -->
			<a class="lightbox-action-btn lightbox-reveal" href={`/library?reveal=${encodeURIComponent(file.url)}`} aria-label="Reveal in Library" title="Reveal in Library" onclick={closeViewer}>⌖</a>
			<button type="button" class="lightbox-action-btn lightbox-fullscreen" aria-pressed={fullscreen} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} onclick={toggleFullscreen}>⛶</button>
		{/if}
		<button type="button" class="lightbox-action-btn lightbox-close" aria-label="Close" bind:this={closeButton} onclick={closeViewer}>×</button>
	</div>
	<div class="sr-only" aria-live="polite">{announcement}</div>
</div>
