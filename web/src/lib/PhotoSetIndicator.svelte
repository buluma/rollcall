<script>
	import { onMount } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { photoSetJob, pollPhotoSetJob, refreshPhotoSetJob, resetPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { discardPhotoSet, photoSetStatusText } from '#lib/photo-set.js';
	import { findMediaFile, notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';

	// The sidebar's note about the photo set being made or waiting for review:
	// which video it is, and a way back to it from any page.
	/** @type {{onopen: () => void}} */
	let { onopen } = $props();

	const RUNNING_POLL_MS = 3000;
	const IDLE_POLL_MS = 15000;
	let dismissing = $state(false);
	let opening = $state(false);
	/** @type {string[]} */
	let favoriteUrls = $state([]);
	let live = true;
	const set = $derived(photoSetJob.current);
	const text = $derived(set ? photoSetStatusText(set) : '');
	const filename = $derived(set ? decodeName(set.url) : '');
	const pollMs = $derived(set?.state === 'running' ? RUNNING_POLL_MS : IDLE_POLL_MS);
	// Photos are dealt with in the viewer's panel; a set without any has
	// nothing there to save or discard.
	const dismissible = $derived(set?.state === 'failed' || (set?.state === 'ready' && !set.photoCount));

	/** @param {string} url */
	function decodeName(url) {
		const name = url.split('/').pop() || url;
		try {
			return decodeURIComponent(name);
		} catch {
			return name;
		}
	}

	// The row can be on any page, so the video's details and favorites are
	// loaded here. Either may fail without keeping the set out of reach.
	async function open() {
		if (!set || opening) return;
		const { url } = set;
		opening = true;
		try {
			const [file, favorites] = await Promise.all([
				findMediaFile(url).catch(() => null),
				/** @type {Promise<{favorites?: string[]} | null>} */ (requestJson('/api/media/favorites')).catch(() => null)
			]);
			// Meanwhile the Vault may have been locked or the session ended.
			if (!live || photoSetJob.current?.url !== url) return;
			favoriteUrls = favorites?.favorites || [];
			openViewer([file || { url, type: 'video', detailsMissing: true }], 0, {
				photoSet: true,
				favorite: favorites ? { isFavorite: (item) => favoriteUrls.includes(item), onToggleFavorite: toggleFavorite } : undefined,
				delete: { onDelete: deleteVideo }
			});
			onopen();
		} finally {
			opening = false;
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
		if (!window.confirm(`Delete "${decodeName(url)}"? This removes the file from disk and cannot be undone.`)) return false;
		try {
			await requestJson('/api/media/media', write('DELETE', url));
			notifyMediaChanged();
			return true;
		} catch (error) {
			window.alert(`Delete failed: ${/** @type {Error} */ (error).message}`);
			return false;
		}
	}

	async function dismiss() {
		if (!set || dismissing) return;
		dismissing = true;
		try {
			await discardPhotoSet(set.id);
		} catch {
			// Already gone or replaced: the refresh below shows what is there now.
		} finally {
			await refreshPhotoSetJob();
			dismissing = false;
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

<!-- Announces the outcome, not every percent on the way there. -->
<span class="sr-only" role="status">{set && set.state !== 'running' ? `${text}: ${filename}` : ''}</span>
{#if set}
	<div class="photo-set-job" class:is-done={set.state !== 'running'}>
		<button type="button" class="photo-set-job-open" aria-label={`${text}: ${filename}`} title={[text, filename, set.error].filter(Boolean).join('\n')} aria-busy={opening} onclick={open}>
			<img src={set.url.replace(/^\/media-files\//, '/api/media/thumb/')} alt="" />
			<span class="sidebar-label"><span class="photo-set-job-status">{text}</span><span class="photo-set-job-name">{filename}</span></span>
		</button>
		{#if dismissible}<button type="button" class="photo-set-job-dismiss sidebar-label" aria-label="Dismiss photo set" title="Dismiss" disabled={dismissing} onclick={dismiss}>×</button>{/if}
	</div>
{/if}
