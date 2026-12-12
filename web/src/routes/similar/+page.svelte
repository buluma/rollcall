<script>
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import MediaCard from '#lib/MediaCard.svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { ApiError, requestJson } from '#lib/rollcall-api.js';

	// "Find more like this" (RC-74): media ranked by CLIP similarity to one
	// library item, opened from the viewer with /similar?url=<media url>.
	// The server applies Library and Vault rules to the source and the
	// matches; this page re-asks it whenever the Vault locks or media changes.

	/** @typedef {import('#lib/rollcall-api.js').MediaFile} MediaFile */
	/** @typedef {{source: MediaFile, state: 'ok' | 'not_indexed', files: MediaFile[], total: number}} SimilarResult */

	const sourceUrl = $derived(page.url.searchParams.get('url') || '');
	let result = $state(/** @type {SimilarResult | null} */ (null));
	let message = $state('');
	let loading = $state(false);
	let revision = 0;

	/** @param {unknown} err */
	function describeError(err) {
		const status = err instanceof ApiError ? err.status : 0;
		if (status === 403) return 'Unlock the Vault to find media like this item.';
		if (status === 404) return 'This item is no longer in the library.';
		if (status === 503) return 'Visual search is unavailable right now. Try again later.';
		return `Similar media could not be loaded: ${/** @type {Error} */ (err).message}`;
	}

	/** @param {string} url */
	async function load(url) {
		const current = ++revision;
		result = null;
		message = '';
		if (!url) {
			message = 'Open an item in the viewer and choose "More like this".';
			return;
		}
		loading = true;
		try {
			/** @type {SimilarResult} */
			const data = await requestJson(`/api/media/similar?url=${encodeURIComponent(url)}`);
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

	function openOriginal() {
		if (result) openViewer([result.source], 0);
	}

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

<svelte:head><title>More like this · Rollcall</title></svelte:head>
<main>
	<section class="review-header"><div><h1>More like this</h1><p>Media that looks similar to this item. Videos are compared by their thumbnail frame.</p></div></section>
	{#if result}
		<section class="similar-source" aria-labelledby="original-heading">
			<h2 id="original-heading">Original item</h2>
			<MediaCard file={result.source} onOpen={openOriginal} />
		</section>
	{/if}
	<div id="similar-status" role="status" aria-live="polite">
		{#if loading}
			<p class="empty-state">Finding similar media…</p>
		{:else if message}
			<p class="empty-state">{message}</p>
		{:else if result?.state === 'not_indexed'}
			<p class="empty-state">This item has not been indexed for visual search yet. Try again after the next indexing round.</p>
		{:else if result && !result.files.length}
			<p class="empty-state">No similar media found.</p>
		{:else if result}
			<h2 id="matches-heading">{result.total} similar {result.total === 1 ? 'item' : 'items'}</h2>
			<p>Most similar first.</p>
		{/if}
	</div>
	{#if result?.state === 'not_indexed'}
		<div class="empty-state-actions"><button type="button" onclick={openOriginal}>Open original item</button></div>
	{:else if result?.files.length}
		<section id="similar-media-grid" class="media-grid" aria-labelledby="matches-heading">
			{#each result.files as file (file.url)}
				<MediaCard {file} onOpen={openMatch} />
			{/each}
		</section>
	{/if}
</main>

<style>
	.similar-source {
		max-width: 220px;
		margin-bottom: 16px;
	}
</style>
