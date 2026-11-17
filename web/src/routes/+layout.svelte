<script>
	import Sidebar from '#lib/Sidebar.svelte';

	/** @type {{children: import('svelte').Snippet}} */
	let { children } = $props();
</script>

<Sidebar />
<div class="main-content" id="main-content">
	{@render children()}
</div>
