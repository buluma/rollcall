<script>
	import { onMount } from 'svelte';
	import { createMomentAlbum, formatClock, listMomentAlbums } from '#lib/moment-albums.js';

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

	/** @param {string} url */
	const thumbUrl = (url) => url.replace(/^\/media-files\//, '/api/media/thumb/');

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
		window.addEventListener('rollcall-vault-locked', reload);
		window.addEventListener('rollcall-media-changed', reload);
		return () => {
			revision++;
			window.removeEventListener('rollcall-vault-locked', reload);
			window.removeEventListener('rollcall-media-changed', reload);
		};
	});
</script>

<section class="album-section" aria-labelledby="moment-albums-heading">
	<h2 id="moment-albums-heading">Moment albums</h2>
	<p class="album-section-intro">Clips cut from your videos. In the media viewer, use ✂ to save a moment.</p>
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
		<div class="album-empty">
			<div>
				<strong>No moment albums yet.</strong>
				<p>Open a video, press ✂ and save a moment to start one.</p>
			</div>
			{#if !formOpen}<button id="moment-album-empty-new" type="button" class="primary-action" onclick={() => (formOpen = true)}>Create moment album</button>{/if}
		</div>
	{:else}
		{#if !formOpen}<button id="moment-album-new" type="button" class="secondary album-more" onclick={() => (formOpen = true)}>New moment album</button>{/if}
		<div class="albums-grid" id="moment-albums-grid">
			{#each albums as album (album.id)}
				<a class="album-card moment-album-card" href={`/albums/moments/${encodeURIComponent(album.id)}`}>
					{#if album.cover}<img class="album-cover" src={thumbUrl(album.cover.mediaUrl)} alt="" loading="lazy" />{/if}
					<h3 title={album.name}>{album.name}</h3>
					<p class="smart-album-count">{album.entryCount} moment{album.entryCount === 1 ? '' : 's'}{album.cover ? ` · starts at ${formatClock(album.cover.start)}` : ''}</p>
				</a>
			{/each}
		</div>
	{/if}
</section>
