<script>
	import { page } from '$app/state';
	import MediaBrowser from '#lib/MediaBrowser.svelte';
</script>

{#key page.params.id}<MediaBrowser scope="album" albumId={page.params.id} />{/key}
