<script>
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { photoSetJob, pollPhotoSetJob, refreshPhotoSetJob, resetPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { discardPhotoSet, photoSetName, photoSetStatusText, photoSetThumb, trashVideoId } from '#lib/photo-set.js';
	import { findMediaFile, notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';

	// The sidebar's rows about the photo sets that are queued, being made or
	// waiting for review: which video each is for, and a way back to it from any
	// page.
	/** @typedef {import('#lib/photo-set.js').PhotoSetSummary} PhotoSetSummary */
	/** @type {{onopen: () => void}} */
	let { onopen } = $props();

	const RUNNING_POLL_MS = 3000;
	const IDLE_POLL_MS = 15000;
	// The ids of the sets being dismissed and opened.
	let dismissing = $state('');
	let opening = $state('');
	/** @type {string[]} */
	let favoriteUrls = $state([]);
	let live = true;
	const isDone = (/** @type {PhotoSetSummary} */ { state }) => state === 'ready' || state === 'failed';
	const pollMs = $derived(photoSetJob.sets.every(isDone) ? IDLE_POLL_MS : RUNNING_POLL_MS);
	// Photos are dealt with in the viewer's panel; a set without any has
	// nothing there to save or discard.
	const isDismissible = (/** @type {PhotoSetSummary} */ { state, photoCount }) =>
		state === 'queued' || state === 'failed' || (state === 'ready' && !photoCount);

	// The row can be on any page, so the video's details and favorites are
	// loaded here. Either may fail without keeping the set out of reach.
	/** @param {PhotoSetSummary} set */
	async function open({ id, url }) {
		if (opening) return;
		// The viewer cannot show a video in the Vault trash; the trash page has its set.
		const trashId = trashVideoId(url);
		if (trashId) {
			onopen();
			await goto(`/vault/trash?photoSet=${encodeURIComponent(trashId)}`);
			return;
		}
		opening = id;
		try {
			const [file, favorites] = await Promise.all([
				findMediaFile(url).catch(() => null),
				/** @type {Promise<{favorites?: string[]} | null>} */ (requestJson('/api/media/favorites')).catch(() => null)
			]);
			// Meanwhile the Vault may have been locked or the session ended.
			if (!live || !photoSetJob.sets.some((set) => set.url === url)) return;
			favoriteUrls = favorites?.favorites || [];
			openViewer([file || { url, type: 'video', detailsMissing: true }], 0, {
				photoSet: true,
				favorite: favorites ? { isFavorite: (item) => favoriteUrls.includes(item), onToggleFavorite: toggleFavorite } : undefined,
				delete: { onDelete: deleteVideo }
			});
			onopen();
		} finally {
			opening = '';
		}
	}

	/** @param {string} method @param {string} url @returns {RequestInit} */
	const write = (method, url) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });

	// The viewer covers the page, so errors use the same kind of browser dialog
	// as the delete confirmation.
	/** @param {string} url */
	async function toggleFavorite(url) {
		try {
			const { favorited } = await requestJson('/api/media/favorites', write('POST', url));
			favoriteUrls = favorited ? [...favoriteUrls, url] : favoriteUrls.filter((item) => item !== url);
			notifyMediaChanged();
		} catch (error) {
			window.alert(`Favorite toggle failed: ${/** @type {Error} */ (error).message}`);
		}
	}

	/** @param {string} url */
	async function deleteVideo(url) {
		if (!window.confirm(`Delete "${photoSetName({ url })}"? This removes the file from disk and cannot be undone.`)) return false;
		try {
			await requestJson('/api/media/media', write('DELETE', url));
			notifyMediaChanged();
			return true;
		} catch (error) {
			window.alert(`Delete failed: ${/** @type {Error} */ (error).message}`);
			return false;
		}
	}

	/** @param {PhotoSetSummary} set */
	async function dismiss({ id }) {
		if (dismissing) return;
		dismissing = id;
		try {
			await discardPhotoSet(id);
		} catch {
			// Already gone or replaced: the refresh below shows what is there now.
		} finally {
			await refreshPhotoSetJob();
			dismissing = '';
		}
	}

	$effect(() => {
		const timer = setInterval(() => { if (!document.hidden) void pollPhotoSetJob(); }, pollMs);
		return () => clearInterval(timer);
	});

	onMount(() => {
		// What an earlier session was shown may not be for this one.
		void resetPhotoSetJob();
		window.addEventListener('rollcall-vault-locked', resetPhotoSetJob);
		window.addEventListener('rollcall-media-changed', refreshPhotoSetJob);
		return () => {
			live = false;
			window.removeEventListener('rollcall-vault-locked', resetPhotoSetJob);
			window.removeEventListener('rollcall-media-changed', refreshPhotoSetJob);
		};
	});
</script>

<!-- Announces each outcome once, not every percent on the way there. -->
<div class="sr-only" role="status" aria-atomic="false">
	{#each photoSetJob.sets.filter(isDone) as set (set.id)}<p>{photoSetStatusText(set)}: {photoSetName(set)}</p>{/each}
</div>
{#if photoSetJob.sets.length}
	<ul class="photo-set-jobs" aria-label="Photo sets">
		{#each photoSetJob.sets as set (set.id)}
			{@const text = photoSetStatusText(set)}
			{@const filename = photoSetName(set)}
			{@const dismissLabel = set.state === 'queued' ? 'Remove from queue' : 'Dismiss photo set'}
			<li class="photo-set-job" class:is-done={isDone(set)}>
				<button type="button" class="photo-set-job-open" aria-label={`${text}: ${filename}`} title={[text, filename, set.error].filter(Boolean).join('\n')} aria-busy={opening === set.id} onclick={() => open(set)}>
					<img src={photoSetThumb(set.url)} alt="" />
					<span class="sidebar-label"><span class="photo-set-job-status">{text}</span><span class="photo-set-job-name">{filename}</span></span>
				</button>
				{#if isDismissible(set)}<button type="button" class="photo-set-job-dismiss sidebar-label" aria-label={`${dismissLabel}: ${filename}`} title={dismissLabel} disabled={dismissing === set.id} onclick={() => dismiss(set)}>×</button>{/if}
			</li>
		{/each}
	</ul>
{/if}
