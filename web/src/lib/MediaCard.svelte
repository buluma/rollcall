<script>
	// @ts-nocheck
	import MediaMeta from '#lib/MediaMeta.svelte';
	import { hasMediaMeta } from '#lib/media-format.js';
	import { hoverPlay } from '#lib/hover-play.js';

	// A media grid card, ported from legacy common.js buildMediaCard with the
	// same markup and classes. The page owns the data and actions:
	// `onOpen(file)` opens it, `favorite` is { isFavorite(file), onToggle(file) },
	// `onTagClick(tag)` filters by a hashtag, and `onLocked(file)` explains a
	// Vault-locked card.
	let { file, onOpen = null, favorite = null, onTagClick = null, onLocked = null } = $props();

	let favoriteBusy = $state(false);
	let favoriteTick = $state(0);
	const filename = $derived(decodeName(file.url));
	const isVideo = $derived(file.type === 'video');
	const isFavorite = $derived(favorite ? (void favoriteTick, Boolean(favorite.isFavorite(file))) : false);
	// Grid thumbnails come from the resized cache; the viewer keeps the original.
	const thumbUrl = $derived(file.url.replace(/^\/media-files\//, '/api/media/thumb/'));

	function decodeName(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	function activate() {
		if (file.vaultLocked) onLocked?.(file);
		else onOpen?.(file);
	}

	async function toggleFavorite(event) {
		event.stopPropagation();
		favoriteBusy = true;
		try {
			await favorite.onToggle(file);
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
			class:is-vault-locked={file.vaultLocked}
			role="button"
			tabindex="0"
			aria-label={file.vaultLocked ? `Vault locked. Unlock the Vault to view ${filename}` : `Open ${isVideo ? 'video' : 'image'} ${filename}`}
			onclick={activate}
			onkeydown={(event) => {
				if (event.key !== 'Enter' && event.key !== ' ') return;
				event.preventDefault();
				activate();
			}}
		>
			{#if file.vaultLocked}
				<span class="media-locked-message">Vault locked</span>
			{:else if isVideo}
				<!-- playsinline: otherwise iOS Safari turns the hover preview fullscreen. -->
				<video src={file.url} poster={thumbUrl} preload="metadata" muted playsinline use:hoverPlay></video>
			{:else}
				<img src={thumbUrl} alt={file.url} loading="lazy" />
			{/if}
		</div>
	</div>
	<div class="media-card-actions">
		{#if favorite}
			<button type="button" class="fav-btn" aria-pressed={isFavorite} aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'} title={isFavorite ? 'Remove from favorites' : 'Add to favorites'} disabled={favoriteBusy} onclick={toggleFavorite}>{isFavorite ? '★' : '☆'}</button>
		{/if}
	</div>
	{#if hasMediaMeta(file)}
		<div class="media-card-meta"><MediaMeta {file} {onTagClick} /></div>
	{:else}
		<div class="media-card-meta is-empty">{isVideo ? 'Video' : 'Photo'}</div>
	{/if}
</article>
