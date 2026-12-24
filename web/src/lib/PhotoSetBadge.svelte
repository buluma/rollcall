<script>
	import { photoSetJob } from '#lib/photo-set-job.svelte.js';
	import { photoSetStatusText } from '#lib/photo-set.js';

	// Marks the video whose photo set is being made or waits for review.
	/** @type {{url: string}} */
	let { url } = $props();

	const set = $derived(photoSetJob.current?.url === url ? photoSetJob.current : null);
</script>

{#if set}
	{@const label = photoSetStatusText(set)}
	<span class="photo-set-badge" role="img" aria-label={label}><span aria-hidden="true">▦ {label}</span></span>
{/if}
