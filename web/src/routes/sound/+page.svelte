<script>
	import { onMount } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import MediaCard from '#lib/MediaCard.svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { ApiError, requestJson } from '#lib/rollcall-api.js';

	// Sound Trails (RC-75): other saved clips that use the same TikTok sound
	// as one item, opened from the viewer with /sound?url=<media url>. Grouped
	// by the sound id saved with each download; the server applies Library and
	// Vault rules, and this page asks again whenever the Vault locks or media
	// changes.

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} MediaFile */
	/** @typedef {{source: MediaFile, sound: MediaFile['music'] | null, files: MediaFile[], total: number}} SoundResult */

	const sourceUrl = $derived(page.url.searchParams.get('url') || '');
	let result = $state(/** @type {SoundResult | null} */ (null));
	let message = $state('');
	let loading = $state(false);
	let revision = 0;
	let returnUrl = $state('');

	// Keep the original browsing location when a match becomes the source.
	afterNavigate(({ from, to }) => {
		if (from && from.route.id !== to?.route.id) returnUrl = from.url.href;
	});

	/** @param {unknown} err */
	function describeError(err) {
		const status = err instanceof ApiError ? err.status : 0;
		if (status === 403) return 'Unlock the Vault to see clips with this sound.';
		if (status === 404) return 'This item is no longer in the library.';
		return `Clips with this sound could not be loaded: ${/** @type {Error} */ (err).message}`;
	}

	/** @param {string} url */
	async function load(url) {
		const current = ++revision;
		result = null;
		message = '';
		if (!url) {
			message = 'Open a video in the viewer and choose "Same sound".';
			return;
		}
		loading = true;
		try {
			/** @type {SoundResult} */
			const data = await requestJson(`/api/media/sound?url=${encodeURIComponent(url)}`);
			if (current !== revision) return;
			result = data;
		} catch (err) {
			if (current === revision) message = describeError(err);
		} finally {
			if (current === revision) loading = false;
		}
	}

	$effect(() => {
		void load(sourceUrl);
	});

	/** @param {MediaFile} file */
	function openMatch(file) {
		if (!result) return;
		openViewer(result.files, Math.max(0, result.files.indexOf(file)));
	}

	onMount(() => {
		const reload = () => void load(sourceUrl);
		window.addEventListener('rollcall-vault-locked', reload);
		window.addEventListener('rollcall-media-changed', reload);
		return () => {
			revision++;
			window.removeEventListener('rollcall-vault-locked', reload);
			window.removeEventListener('rollcall-media-changed', reload);
		};
	});
</script>

<svelte:head><title>Same sound · Rollcall</title></svelte:head>
<main>
	<a class="back-link" href={returnUrl || '/library'}>{returnUrl ? 'Back to browsing' : 'Back to Library'}</a>
	<section class="review-header">
		<div>
			<h1>Same sound</h1>
			{#if result?.sound}
				<p>♫ {result.sound.title || 'Untitled sound'}{result.sound.author ? ` · ${result.sound.author}` : ''}{result.sound.original ? ' · original sound' : ''}</p>
			{:else}
				<p>Other saved clips that use the same TikTok sound.</p>
			{/if}
		</div>
	</section>
	{#if result}
		<section class="similar-source" aria-labelledby="source-heading">
			<h2 id="source-heading">Source clip</h2>
			<MediaCard file={result.source} onOpen={() => result && openViewer([result.source], 0)} />
		</section>
	{/if}
	<div id="sound-status" role="status" aria-live="polite">
		{#if loading}
			<p class="empty-state">Finding clips with this sound…</p>
		{:else if message}
			<p class="empty-state">{message}</p>
		{:else if result && !result.sound}
			<p class="empty-state">The sound this clip uses isn't known yet. It's saved for new downloads, and filled in for older ones when their metadata is refreshed.</p>
		{:else if result && !result.files.length}
			<p class="empty-state">No other saved clips use this sound.</p>
		{:else if result}
			<p>{result.total} other {result.total === 1 ? 'clip uses' : 'clips use'} this sound.</p>
		{/if}
	</div>
	{#if result?.files.length}
		<h2 id="matches-heading">Other clips using this sound</h2>
		<section id="sound-media-grid" class="media-grid" aria-labelledby="matches-heading">
			{#each result.files as file (file.url)}
				<MediaCard {file} onOpen={openMatch} />
			{/each}
		</section>
	{/if}
</main>

<style>
	h2 {
		font-size: 16px;
		margin: 0 0 8px;
	}

	.similar-source {
		max-width: 220px;
		margin-bottom: 16px;
	}
</style>
