<script>
	import { onMount } from 'svelte';
	import { addedSummary, addToAlbum, countFiles, createFileAlbum, listFileAlbums } from '#lib/file-albums.js';

	// Puts the selected files in an album that exists or a new one (RC-196).
	// Opens when it is mounted. What could not be added can be sent again, as a
	// file is never in an album twice.

	/** @type {{urls: string[], onclose: () => unknown, onadded: (message: string) => unknown}} */
	let { urls, onclose, onadded } = $props();

	const NEW_ALBUM = '';
	/** @type {HTMLDialogElement} */
	let dialog;
	let albums = $state(/** @type {import('#lib/file-albums.js').FileAlbum[]} */ ([]));
	let albumId = $state(NEW_ALBUM);
	let newName = $state('');
	let loading = $state(true);
	let saving = $state(false);
	let message = $state('');

	/** @param {SubmitEvent} event */
	async function save(event) {
		event.preventDefault();
		if (saving) return;
		saving = true;
		message = '';
		try {
			let target = albums.find((album) => album.id === albumId);
			if (!target) {
				target = (await createFileAlbum(newName.trim())).album;
				// Trying again must not make another one.
				albums = [...albums, target];
				albumId = target.id;
			}
			const result = await addToAlbum(target.id, urls);
			const summary = addedSummary(result, target.name);
			if (result.error) message = `${summary} The rest could not be added: ${/** @type {Error} */ (result.error).message}`;
			else onadded(summary);
		} catch (error) {
			message = `Could not add to the album: ${/** @type {Error} */ (error).message}`;
		} finally {
			saving = false;
		}
	}

	onMount(() => {
		dialog.showModal();
		listFileAlbums()
			.then((result) => {
				albums = result.albums;
				albumId = albums.at(-1)?.id ?? NEW_ALBUM;
			})
			.catch((error) => (message = `Albums could not be loaded: ${error.message}`))
			.finally(() => (loading = false));
	});
</script>

<dialog bind:this={dialog} aria-labelledby="add-to-album-title" {onclose} onclick={(event) => { if (event.target === dialog) dialog.close(); }}>
	<form class="smart-album-fields" onsubmit={save}>
		<h2 id="add-to-album-title">Add {countFiles(urls.length)} to an album</h2>
		<label>Album
			<select bind:value={albumId} disabled={loading || saving}>
				{#each albums as album (album.id)}<option value={album.id}>{album.name}</option>{/each}
				<option value={NEW_ALBUM}>New album…</option>
			</select>
		</label>
		{#if !loading && albumId === NEW_ALBUM}
			<label>New album name
				<input type="text" maxlength="120" required disabled={saving} placeholder="e.g. Summer trip" bind:value={newName} />
			</label>
		{/if}
		{#if message}<p role="alert">{message}</p>{/if}
		<div class="smart-album-actions">
			<button type="submit" class="primary-action" disabled={loading || saving}>{saving ? 'Adding…' : 'Add'}</button>
			<button type="button" class="secondary" onclick={() => dialog.close()}>Cancel</button>
		</div>
	</form>
</dialog>

<style>
	dialog { width: min(420px, calc(100% - 32px)); margin: auto; padding: 20px; color: var(--text); background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.3); }
	dialog::backdrop { background: rgba(0,0,0,.5); }
	form { grid-template-columns: minmax(0, 1fr); margin: 0; }
	h2, p { margin: 0; }
	h2 { font-size: 16px; }
	p { font-size: 12px; }
</style>
