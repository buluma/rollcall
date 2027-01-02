<script>
	import { onMount } from 'svelte';
	import { countFiles, coverUrl, createFileAlbum, listFileAlbums } from '#lib/file-albums.js';

	// The Albums page's "Your albums" section (RC-196): albums of picked files,
	// filled from the selection bar of the gallery. Counts and covers come from
	// the server, which leaves out Vault files while the Vault is locked.

	/** @type {{search?: string}} */
	let { search = '' } = $props();
	let albums = $state(/** @type {import('#lib/file-albums.js').FileAlbum[]} */ ([]));
	let loading = $state(true);
	let error = $state('');
	let formOpen = $state(false);
	let name = $state('');
	let creating = $state(false);
	let formError = $state('');
	let revision = 0;
	let shown = $derived(albums.filter((album) => album.name.toLowerCase().includes(search.trim().toLowerCase())));

	async function load() {
		const current = ++revision;
		loading = true;
		try {
			const result = await listFileAlbums();
			if (current !== revision) return;
			albums = result.albums;
			error = '';
		} catch (err) {
			if (current === revision) error = /** @type {Error} */ (err).message;
		} finally {
			if (current === revision) loading = false;
		}
	}

	/** @param {SubmitEvent} event */
	async function create(event) {
		event.preventDefault();
		if (creating) return;
		creating = true;
		formError = '';
		try {
			await createFileAlbum(name.trim());
			name = '';
			formOpen = false;
			await load();
		} catch (err) {
			formError = /** @type {Error} */ (err).message;
		} finally {
			creating = false;
		}
	}

	onMount(() => {
		void load();
		const reload = () => void load();
		const locked = () => {
			// Covers may show Vault files.
			albums = [];
			reload();
		};
		window.addEventListener('rollcall-vault-locked', locked);
		window.addEventListener('rollcall-media-changed', reload);
		return () => {
			revision++;
			window.removeEventListener('rollcall-vault-locked', locked);
			window.removeEventListener('rollcall-media-changed', reload);
		};
	});
</script>

<section class="album-section" aria-labelledby="file-albums-heading">
	<h2 id="file-albums-heading">Your albums</h2>
	<p class="album-section-intro">Albums of files you pick. Select files in the Library or Vault and choose Add to album.</p>
	{#if !formOpen}<button id="file-album-new" type="button" class="primary-action" onclick={() => (formOpen = true)}>New album</button>{/if}
	{#if formOpen}
		<form id="file-album-form" class="smart-album-form" onsubmit={create}>
			<div class="smart-album-fields">
				<label for="file-album-name">Name
					<input id="file-album-name" type="text" maxlength="120" required placeholder="e.g. Summer trip" bind:value={name} />
				</label>
			</div>
			<div class="smart-album-actions">
				<button type="submit" class="primary-action" disabled={creating}>{creating ? 'Creating…' : 'Create album'}</button>
				<button type="button" onclick={() => (formOpen = false)}>Cancel</button>
				{#if formError}<span role="alert">{formError}</span>{/if}
			</div>
		</form>
	{/if}
	{#if error}
		<p class="empty-state" role="alert">Could not load your albums: {error}</p>
	{:else if loading && !albums.length}
		<p class="empty-state" role="status">Loading your albums…</p>
	{:else if !shown.length}
		<p class="empty-state">{albums.length ? 'No matching albums.' : 'No albums yet.'}</p>
	{:else}
		<div class="albums-grid" id="file-albums-grid">
			{#each shown as album (album.id)}
				<a class="album-card moment-album-card" href={`/albums/files/${encodeURIComponent(album.id)}`}>
					{#if album.cover}<img class="album-cover" src={coverUrl(album.cover)} alt="" loading="lazy" />{/if}
					<h3 title={album.name}>{album.name}</h3>
					<p class="smart-album-count">{countFiles(album.count)}</p>
				</a>
			{/each}
		</div>
	{/if}
</section>

<style>
	#file-albums-grid { margin-top: 12px; }
</style>
