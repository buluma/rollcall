<script>
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { deleteFileAlbum, getFileAlbum, renameFileAlbum } from '#lib/file-albums.js';

	// The name of an album of picked files (RC-196) above its files, and the
	// ways to change the album itself.

	/** @type {{id: string, name: string}} */
	let { id, name = $bindable() } = $props();
	let renaming = $state(false);
	let newName = $state('');
	let busy = $state(false);
	let message = $state('');

	/** @param {() => Promise<unknown>} action */
	async function run(action) {
		if (busy) return;
		busy = true;
		message = '';
		try {
			await action();
		} catch (error) {
			message = /** @type {Error} */ (error).message;
		} finally {
			busy = false;
		}
	}

	/** @param {SubmitEvent} event */
	function rename(event) {
		event.preventDefault();
		void run(async () => {
			name = (await renameFileAlbum(id, newName.trim())).album.name;
			renaming = false;
		});
	}

	function remove() {
		if (!window.confirm(`Delete the album “${name}”? The files themselves are not deleted.`)) return;
		void run(async () => {
			await deleteFileAlbum(id);
			await goto('/albums');
		});
	}

	onMount(() => {
		// The list of files below says when the album cannot be read.
		getFileAlbum(id).then(({ album }) => (name = album.name), () => {});
	});
</script>

<p><a href="/albums">← Albums</a></p>
{#if name}
	<section class="review-header">
		{#if renaming}
			<form onsubmit={rename}>
				<label class="sr-only" for="file-album-rename">Album name</label>
				<input id="file-album-rename" type="text" maxlength="120" required bind:value={newName} />
				<button type="submit" class="primary-action" disabled={busy}>Save</button>
				<button type="button" onclick={() => (renaming = false)}>Cancel</button>
			</form>
		{:else}
			<h2>{name}</h2>
			<div class="maintenance-header-actions">
				<button type="button" disabled={busy} onclick={() => { newName = name; renaming = true; }}>Rename</button>
				<button type="button" class="danger" disabled={busy} onclick={remove}>Delete album</button>
			</div>
		{/if}
	</section>
	{#if message}<p role="alert">{message}</p>{/if}
{/if}

<style>
	form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	h2 { overflow-wrap: anywhere; min-width: 0; }
</style>
