<script>
	import { onMount } from 'svelte';
	import { createMomentAlbum, formatClock, listMomentAlbums, momentThumbUrl } from '#lib/moment-albums.js';

	// The Albums page's "Moment albums" section (RC-76): albums of saved video
	// ranges, made from the media viewer's "Save a moment" panel or here.
	// Counts and covers come from the server, which leaves out Vault entries
	// while the Vault is locked, so the list reloads when it locks.

	let albums = $state(/** @type {import('#lib/moment-albums.js').MomentAlbum[]} */ ([]));
	let loading = $state(true);
	let error = $state('');
	let formOpen = $state(false);
	let name = $state('');
	let creating = $state(false);
	let formError = $state('');
	let revision = 0;

	async function load() {
		const current = ++revision;
		loading = true;
		try {
			const data = await listMomentAlbums();
			if (current !== revision) return;
			albums = data?.albums || [];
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
			const { album } = await createMomentAlbum(name.trim());
			albums = [...albums, album];
			name = '';
			formOpen = false;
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

<section class="album-section" aria-labelledby="moment-albums-heading">
	<h2 id="moment-albums-heading">Moment albums</h2>
	<p class="album-section-intro">Collect video excerpts here. Open a video and choose ✂ Save a moment to add a time range to an album.</p>
	{#if !loading && !error && !formOpen}<button id="moment-album-new" type="button" class="primary-action" onclick={() => (formOpen = true)}>New moment album</button>{/if}
	{#if formOpen}
		<form id="moment-album-form" class="smart-album-form" onsubmit={create}>
			<div class="smart-album-fields">
				<label for="moment-album-name">Name
					<input id="moment-album-name" type="text" maxlength="120" required placeholder="e.g. Punchlines" bind:value={name} />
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
		<p class="empty-state" role="alert">Could not load moment albums: {error}</p>
	{:else if loading && !albums.length}
		<p class="empty-state" role="status">Loading moment albums…</p>
	{:else if !albums.length}
		<p class="empty-state">No moment albums yet.</p>
	{:else}
		<div class="albums-grid" id="moment-albums-grid">
			{#each albums as album (album.id)}
				<a class="album-card moment-album-card" href={`/albums/moments/${encodeURIComponent(album.id)}`}>
					{#if album.cover}<img class="album-cover" src={momentThumbUrl(album.cover.mediaUrl, album.cover.start)} alt="" loading="lazy" />{/if}
					<h3 title={album.name}>{album.name}</h3>
					<p class="smart-album-count">{album.entryCount} moment{album.entryCount === 1 ? '' : 's'}{album.cover ? ` · starts at ${formatClock(album.cover.start)}` : ''}</p>
				</a>
			{/each}
		</div>
	{/if}
</section>

<style>
	#moment-album-new { margin-bottom: 12px; }
</style>
