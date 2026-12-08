<script>
	import { onMount } from 'svelte';
	import { ApiError } from '#lib/rollcall-api.js';
	import { addMoment, createMomentAlbum, formatClock, initialRange, listMomentAlbums } from '#lib/moment-albums.js';

	// The media viewer's "Save a moment" panel (RC-76): pick a start and end in
	// the open video, an optional title and a moment album, and save. The range
	// starts at the playhead; "Now" buttons take the playhead again.

	/** @type {{file: import('#lib/media-viewer.svelte.js').ViewerFile, getVideo: () => HTMLVideoElement | null | undefined}} */
	let { file, getVideo } = $props();

	const NEW_ALBUM = '__new';
	let albums = $state(/** @type {import('#lib/moment-albums.js').MomentAlbum[]} */ ([]));
	let albumId = $state(NEW_ALBUM);
	let newName = $state('');
	let start = $state(0);
	let end = $state(0);
	let title = $state('');
	let saving = $state(false);
	let message = $state('');
	let failed = $state(false);

	const rangeText = $derived(end > start ? `${formatClock(start)} – ${formatClock(end)}` : 'End must be after start');

	/** @param {'start' | 'end'} which */
	function setNow(which) {
		const now = Math.round((getVideo()?.currentTime || 0) * 10) / 10;
		if (which === 'start') start = now;
		else end = now;
	}

	/** @param {unknown} err */
	function describe(err) {
		if (err instanceof ApiError && err.status === 403) return 'Unlock the Vault to save moments from this video.';
		return /** @type {Error} */ (err).message || 'Could not save the moment.';
	}

	/** @param {SubmitEvent} event */
	async function save(event) {
		event.preventDefault();
		if (saving) return;
		message = '';
		failed = false;
		saving = true;
		try {
			let target = albums.find((album) => album.id === albumId);
			if (albumId === NEW_ALBUM) {
				target = (await createMomentAlbum(newName.trim())).album;
				albums = [...albums, target];
				albumId = target.id;
				newName = '';
			}
			if (!target) throw new Error('Choose an album.');
			await addMoment(target.id, { mediaUrl: file.url, start, end, title: title.trim() || null });
			message = `Saved ${formatClock(start)} – ${formatClock(end)} to “${target.name}”.`;
			title = '';
		} catch (err) {
			failed = true;
			message = describe(err);
		} finally {
			saving = false;
		}
	}

	onMount(() => {
		const video = getVideo();
		({ start, end } = initialRange(video?.currentTime ?? 0, video?.duration ?? Number.NaN));
		let live = true;
		listMomentAlbums()
			.then((data) => {
				if (!live) return;
				albums = data?.albums || [];
				if (albums.length) albumId = albums[albums.length - 1].id;
			})
			.catch((err) => {
				if (!live) return;
				failed = true;
				message = `Albums could not be loaded: ${describe(err)}`;
			});
		return () => {
			live = false;
		};
	});
</script>

<form class="moment-capture" aria-label="Save a moment" onsubmit={save}>
	<div class="lightbox-meta-heading">Save a moment</div>
	<div class="moment-capture-range">
		<label>Start (s)
			<input type="number" min="0" step="0.1" bind:value={start} />
		</label>
		<button type="button" class="moment-capture-now" onclick={() => setNow('start')}>Now</button>
		<label>End (s)
			<input type="number" min="0" step="0.1" bind:value={end} />
		</label>
		<button type="button" class="moment-capture-now" onclick={() => setNow('end')}>Now</button>
	</div>
	<p class="moment-capture-summary" aria-live="polite">{rangeText}</p>
	<label>Title (optional)
		<input type="text" maxlength="200" placeholder="e.g. The punchline" bind:value={title} />
	</label>
	<label>Album
		<select bind:value={albumId}>
			{#each albums as album (album.id)}<option value={album.id}>{album.name}</option>{/each}
			<option value={NEW_ALBUM}>New album…</option>
		</select>
	</label>
	{#if albumId === NEW_ALBUM}
		<label>New album name
			<input type="text" maxlength="120" required placeholder="e.g. Recipe steps" bind:value={newName} />
		</label>
	{/if}
	<button type="submit" class="primary-action" disabled={saving || !(end > start)}>{saving ? 'Saving…' : 'Save moment'}</button>
	{#if message}<p class="moment-capture-status" class:maintenance-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
</form>
