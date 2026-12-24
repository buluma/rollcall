<script>
	import { onMount } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { photoSetJob, refreshPhotoSetJob, resetPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { discardPhotoSet, photoSetStatusText } from '#lib/photo-set.js';

	// The sidebar's note about the photo set being made or waiting for review:
	// which video it is, and a way back to it from any page.
	/** @type {{onopen: () => void}} */
	let { onopen } = $props();

	const RUNNING_POLL_MS = 3000;
	const IDLE_POLL_MS = 15000;
	let dismissing = $state(false);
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

	function open() {
		if (!set) return;
		openViewer([{ url: set.url, type: 'video' }], 0, { photoSet: true });
		onopen();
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
		const timer = setInterval(() => { if (!document.hidden) void refreshPhotoSetJob(); }, pollMs);
		return () => clearInterval(timer);
	});

	onMount(() => {
		void refreshPhotoSetJob();
		window.addEventListener('rollcall-vault-locked', resetPhotoSetJob);
		return () => window.removeEventListener('rollcall-vault-locked', resetPhotoSetJob);
	});
</script>

<!-- Announces the outcome, not every percent on the way there. -->
<span class="sr-only" role="status">{set && set.state !== 'running' ? `${text}: ${filename}` : ''}</span>
{#if set}
	<div class="photo-set-job" class:is-done={set.state !== 'running'}>
		<button type="button" class="photo-set-job-open" aria-label={`${text}: ${filename}`} title={[text, filename, set.error].filter(Boolean).join('\n')} onclick={open}>
			<img src={set.url.replace(/^\/media-files\//, '/api/media/thumb/')} alt="" />
			<span class="sidebar-label"><span class="photo-set-job-status">{text}</span><span class="photo-set-job-name">{filename}</span></span>
		</button>
		{#if dismissible}<button type="button" class="photo-set-job-dismiss sidebar-label" aria-label="Dismiss photo set" title="Dismiss" disabled={dismissing} onclick={dismiss}>×</button>{/if}
	</div>
{/if}
