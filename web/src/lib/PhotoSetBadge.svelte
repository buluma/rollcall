<script>
	import { photoSetJob } from '#lib/photo-set-job.svelte.js';
	import { photoSetStatusText } from '#lib/photo-set.js';

	// Marks the video that has a photo set: queued, being made or waiting for review.
	/** @type {{url: string}} */
	let { url } = $props();

	const set = $derived(photoSetJob.sets.find((item) => item.url === url));
</script>

{#if set}
	{@const label = photoSetStatusText(set)}
	<span class="photo-set-badge" role="img" aria-label={label}><span aria-hidden="true">▦ {label}</span></span>
{/if}
