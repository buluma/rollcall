<script>
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import DownloadHistory from './DownloadHistory.svelte';
	import ProfileDownloads from './ProfileDownloads.svelte';

	const tabs = [
		{ id: 'history', label: 'History', summary: 'Profile and favorites sync history.' },
		{ id: 'profiles', label: 'Backfills & monitoring', summary: 'Backfill older posts or check a profile on a schedule.' },
	];
	const tab = $derived(tabs.find(item => item.id === page.url.searchParams.get('tab')) ?? tabs[0]);

	/** @param {string} id */
	function select(id) {
		const url = new URL(page.url.href);
		if (id === tabs[0].id) url.searchParams.delete('tab');
		else url.searchParams.set('tab', id);
		void goto(url, { replace: true, reset: false });
	}
</script>

<svelte:head><title>Downloads · Rollcall</title></svelte:head>
<main>
	<header class="workspace-heading"><h1>Downloads</h1><p>{tab.summary}</p></header>
	<nav class="downloads-tabs" aria-label="Downloads views">
		{#each tabs as item (item.id)}<button type="button" aria-pressed={tab.id === item.id} onclick={() => select(item.id)}>{item.label}</button>{/each}
	</nav>
	<!-- Each view owns its polling and Vault-lock handling, so only the visible one stays mounted. -->
	{#if tab.id === 'profiles'}<ProfileDownloads />{:else}<DownloadHistory />{/if}
</main>

<style>
	.downloads-tabs { display:flex; flex-wrap:wrap; gap:8px; margin:16px 0; }
	.downloads-tabs button { background:var(--card-bg); border-color:var(--border); color:var(--text); }
	.downloads-tabs button[aria-pressed='true'] { background:var(--accent); border-color:var(--accent); color:#fff; }
</style>
