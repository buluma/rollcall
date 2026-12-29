<script>
	import MediaMeta from '#lib/MediaMeta.svelte';
	import PhotoSetBadge from '#lib/PhotoSetBadge.svelte';
	import { formatBytes, hasMediaMeta } from '#lib/media-format.js';
	import { hoverPlay } from '#lib/hover-play.js';

	// A media grid card, ported from legacy common.js buildMediaCard with the
	// same markup and classes. The page owns the data and actions:
	// `onOpen(file)` opens it, `favorite` is { isFavorite(file), onToggle(file) },
	// and `onTagClick(tag)` filters by a hashtag.
	/** @typedef {import('#lib/rollcall-api.js').MediaFile} MediaFile */
	/**
	 * @type {{
	 *   file: MediaFile,
	 *   onOpen?: ((file: MediaFile) => unknown) | null,
	 *   favorite?: {isFavorite: (file: MediaFile) => boolean, onToggle: (file: MediaFile) => unknown} | null,
	 *   onTagClick?: ((tag: string) => unknown) | null,
	 *   showsSize?: boolean,
	 * }}
	 */
	let { file, onOpen = null, favorite = null, onTagClick = null, showsSize = false } = $props();

	let favoriteBusy = $state(false);
	let favoriteTick = $state(0);
	const filename = $derived(decodeName(file.url));
	const isVideo = $derived(file.type === 'video');
	const isFavorite = $derived(favorite ? (void favoriteTick, Boolean(favorite.isFavorite(file))) : false);
	// Grid thumbnails come from the resized cache; the viewer keeps the original.
	const thumbUrl = $derived(file.url.replace(/^\/media-files\//, '/api/media/thumb/'));

	/** @param {string} url */
	function decodeName(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	function activate() {
		onOpen?.(file);
	}

	/** @param {MouseEvent} event */
	async function toggleFavorite(event) {
		event.stopPropagation();
		favoriteBusy = true;
		try {
			// The button that calls this only renders when `favorite` is set.
			await /** @type {NonNullable<typeof favorite>} */ (favorite).onToggle(file);
		} finally {
			favoriteBusy = false;
			favoriteTick += 1;
		}
	}
</script>

<article class="media-card" data-url={file.url}>
	<div class="media-thumb-wrap">
		<div
			class="media-thumb"
			class:is-video={isVideo}
			role="button"
			tabindex="0"
			aria-label={`Open ${isVideo ? 'video' : 'image'} ${filename}`}
			onclick={activate}
			onkeydown={(event) => {
				if (event.key !== 'Enter' && event.key !== ' ') return;
				event.preventDefault();
				activate();
			}}
		>
			{#if isVideo}
				<!-- playsinline: otherwise iOS Safari turns the hover preview fullscreen. -->
				<video src={file.url} poster={thumbUrl} preload="metadata" muted playsinline use:hoverPlay></video>
			{:else}
				<img src={thumbUrl} alt={file.url} loading="lazy" />
			{/if}
		</div>
		<PhotoSetBadge url={file.url} />
	</div>
	<div class="media-card-actions">
		{#if favorite}
			<button type="button" class="fav-btn" aria-pressed={isFavorite} aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'} title={isFavorite ? 'Remove from favorites' : 'Add to favorites'} disabled={favoriteBusy} onclick={toggleFavorite}>{isFavorite ? '★' : '☆'}</button>
		{/if}
	</div>
	{#if showsSize && file.size !== undefined}<div class="media-card-meta media-card-size">{formatBytes(file.size)}</div>{/if}
	{#if hasMediaMeta(file)}
		<div class="media-card-meta"><MediaMeta {file} {onTagClick} /></div>
	{:else}
		<div class="media-card-meta is-empty">{isVideo ? 'Video' : 'Photo'}</div>
	{/if}
</article>
