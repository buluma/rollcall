<script>
	import { onMount } from 'svelte';
	import { notifyMediaChanged } from '#lib/rollcall-api.js';
	import { formatClock } from '#lib/moment-albums.js';
	import { refreshPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { discardPhotoSet, getPhotoSet, photoCount, photoSetErrorText, savedText, savePhotoSet, startPhotoSet } from '#lib/photo-set.js';

	// The media viewer's "Make photo set" panel: starts picking photos from the
	// open video, then shows them to untick the duds before any are saved. The
	// server keeps the set, so closing the panel or the page loses nothing.
	// With `existingOnly` it shows the set that is there, and starts a run only
	// when asked to.

	/** @type {{file: import('#lib/media-viewer.svelte.js').ViewerFile, existingOnly?: boolean, close: () => void}} */
	let { file, existingOnly = false, close } = $props();

	const POLL_MS = 1000;
	const GONE = 'This photo set is gone. It may have been saved, discarded or replaced, or the server restarted.';
	/** @type {import('#lib/photo-set.js').PhotoSet | null} */
	let set = $state(null);
	/** @type {boolean[]} */
	let picked = $state([]);
	let busy = $state(false);
	let message = $state('');
	let failure = $state('');
	let gone = $state(false);
	let live = true;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;

	const chosen = $derived(picked.flatMap((on, i) => (on ? [i] : [])));

	/** @param {import('#lib/photo-set.js').PhotoSet | null} next */
	function show(next) {
		if (!live) return;
		set = next;
		if (next?.state === 'queued' || next?.state === 'running') timer = setTimeout(poll, POLL_MS);
		else picked = (next?.photos || []).map(() => true);
	}

	/** Shows the set that is there, or says that there is none. */
	async function showExisting() {
		show((await getPhotoSet(file.url)).set);
		gone = !set;
		if (gone) failure = GONE;
	}

	async function poll() {
		try {
			await showExisting();
		} catch (error) {
			if (live) failure = photoSetErrorText(error);
		}
	}

	// Picks up a set that is already there and otherwise makes one. A failed
	// set counts as none.
	async function resumeOrStart() {
		const existing = (await getPhotoSet(file.url)).set;
		show(existing && existing.state !== 'failed' ? existing : (await startPhotoSet(file.url)).set);
	}

	/** @param {() => Promise<void>} action */
	async function load(action) {
		busy = true;
		failure = '';
		message = '';
		set = null;
		gone = false;
		try {
			await action();
		} catch (error) {
			if (live) failure = photoSetErrorText(error);
		} finally {
			busy = false;
			void refreshPhotoSetJob();
		}
	}

	async function save() {
		if (!set || busy) return;
		busy = true;
		failure = '';
		try {
			const result = await savePhotoSet(set.id, chosen);
			notifyMediaChanged();
			set = null;
			message = savedText(result);
		} catch (error) {
			failure = photoSetErrorText(error);
		} finally {
			busy = false;
			void refreshPhotoSetJob();
		}
	}

	async function discard() {
		if (!set || busy) return;
		busy = true;
		clearTimeout(timer);
		try {
			await discardPhotoSet(set.id);
			close();
		} catch (error) {
			failure = photoSetErrorText(error);
			busy = false;
		} finally {
			void refreshPhotoSetJob();
		}
	}

	onMount(() => {
		void load(existingOnly ? showExisting : resumeOrStart);
		return () => {
			live = false;
			clearTimeout(timer);
		};
	});
</script>

<section class="photo-set" aria-label="Photo set">
	<div class="lightbox-meta-heading">Photo set</div>
	{#if failure}<p class="photo-set-note maintenance-error" role="alert">{failure}</p>{/if}
	{#if message}<p class="photo-set-note" role="status">{message}</p>{/if}
	{#if set?.state === 'queued'}
		<p class="photo-set-note" role="status">In the queue: photo sets are made one at a time. You can close this and come back.</p>
		<button type="button" class="photo-set-secondary" disabled={busy} onclick={discard}>Remove from queue</button>
	{:else if set?.state === 'running'}
		<p class="photo-set-note" role="status">Looking for good photos. You can close this and come back.</p>
		<progress aria-label="Photo set progress" max={set.total || 1} value={set.done}></progress>
		<button type="button" class="photo-set-secondary" disabled={busy} onclick={discard}>Cancel</button>
	{:else if set?.state === 'ready' && set.photos.length}
		<p class="photo-set-note">Untick the ones you don’t want. Nothing is saved until you choose Save.</p>
		<div class="photo-set-actions">
			<button type="button" class="primary-action" disabled={busy || !chosen.length} onclick={save}>{busy ? 'Saving…' : `Save ${photoCount(chosen.length)}`}</button>
			<button type="button" class="photo-set-secondary" disabled={busy} onclick={() => (picked = picked.map(() => !chosen.length))}>{chosen.length ? 'Untick all' : 'Tick all'}</button>
			<button type="button" class="photo-set-secondary" disabled={busy} onclick={discard}>Discard</button>
		</div>
		<div class="photo-set-grid">
			{#each set.photos as photo, i (photo.sec)}
				<label class="photo-set-item" class:is-off={!picked[i]}>
					<img src={photo.preview} alt={`Photo at ${formatClock(photo.sec)}`} />
					<input type="checkbox" aria-label={`Keep the photo at ${formatClock(photo.sec)}`} bind:checked={picked[i]} disabled={busy} />
				</label>
			{/each}
		</div>
	{:else if set?.state === 'ready'}
		<p class="photo-set-note" role="status">No clear photos were found in this video.</p>
	{:else if set?.state === 'failed'}
		<p class="photo-set-note maintenance-error" role="alert">Could not make a photo set: {set.error}</p>
	{/if}
	{#if !busy && (failure || set?.state === 'failed') && set?.state !== 'ready'}
		<button type="button" class="photo-set-secondary" onclick={() => load(existingOnly && !gone && set?.state !== 'failed' ? showExisting : resumeOrStart)}>{gone ? 'Make a new set' : 'Try again'}</button>
	{/if}
</section>
