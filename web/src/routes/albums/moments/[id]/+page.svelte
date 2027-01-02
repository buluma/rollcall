<script>
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { ApiError } from '#lib/rollcall-api.js';
	import {
		deleteMomentAlbum,
		formatClock,
		getMomentAlbum,
		momentThumbUrl,
		removeMoment,
		renameMomentAlbum,
		reorderMoments,
		updateMoment
	} from '#lib/moment-albums.js';

	// One moment album (RC-76): its saved video ranges in order, each editable
	// (title, start, end), movable and removable, and playable in the viewer,
	// which opens each clip at its start and pauses at its end. Entries from
	// vaulted videos are left out by the server while the Vault is locked.

	/** @typedef {import('#lib/moment-albums.js').MomentEntry} MomentEntry */
	/** @typedef {{title: string, start: number, end: number}} Draft */

	const albumId = $derived(page.params.id || '');
	let album = $state(/** @type {import('#lib/moment-albums.js').MomentAlbum | null} */ (null));
	let message = $state('');
	let notice = $state('');
	let refreshError = $state('');
	let loading = $state(true);
	let busy = $state(false);
	let editing = $state(false);
	let renaming = $state(false);
	let newName = $state('');
	let drafts = $state(/** @type {Record<string, Draft>} */ ({}));
	let revision = 0;
	let albumRevision = 0;

	const entries = $derived(album?.entries || []);
	const playable = $derived(entries.filter((entry) => !entry.missing));

	/** @param {MomentEntry} entry */
	const draftFor = (entry) => ({ title: entry.title || '', start: entry.start, end: entry.end });

	/** @param {Draft} next @param {Draft | undefined} draft @param {Draft | undefined} baseline */
	function rebaseDraft(next, draft, baseline) {
		if (!draft || !baseline) return next;
		return {
			title: draft.title === baseline.title ? next.title : draft.title,
			start: draft.start === baseline.start ? next.start : draft.start,
			end: draft.end === baseline.end ? next.end : draft.end
		};
	}

	/** @param {MomentEntry} entry */
	function changed(entry) {
		const draft = drafts[entry.id];
		return Boolean(draft) && (draft.title.trim() !== (entry.title || '') || draft.start !== entry.start || draft.end !== entry.end);
	}

	/** @param {unknown} err */
	function describe(err) {
		const status = err instanceof ApiError ? err.status : 0;
		if (status === 404) return 'This album no longer exists.';
		if (status === 403) return 'Unlock the Vault to change this album.';
		return /** @type {Error} */ (err).message;
	}

	function toggleEditing() {
		if (editing) {
			const unsaved = entries.some(changed) || (renaming && newName.trim() !== album?.name);
			if (unsaved && !window.confirm('Discard unsaved album edits?')) return;
			drafts = Object.fromEntries(entries.map((entry) => [entry.id, draftFor(entry)]));
			renaming = false;
		}
		editing = !editing;
	}

	/** @param {string} id */
	async function load(id) {
		const current = ++revision;
		loading = true;
		try {
			const data = await getMomentAlbum(id);
			if (current !== revision) return;
			const baseline = new Map(entries.map((entry) => [entry.id, draftFor(entry)]));
			drafts = Object.fromEntries((data.album.entries || []).map((entry) => [
				entry.id,
				rebaseDraft(draftFor(entry), drafts[entry.id], baseline.get(entry.id))
			]));
			album = data.album;
			message = '';
			refreshError = '';
		} catch (err) {
			if (current !== revision) return;
			const refused = err instanceof ApiError && [401, 403, 404].includes(err.status);
			if (album && !refused) {
				// Keep the album and its unsaved edits when only the refresh failed.
				refreshError = `Could not refresh the album: ${describe(err)}`;
				return;
			}
			album = null;
			message = describe(err);
		} finally {
			if (current === revision) loading = false;
		}
	}

	function resetAlbum() {
		albumRevision++;
		album = null;
		drafts = {};
		notice = '';
		refreshError = '';
		busy = false;
	}

	$effect(() => {
		resetAlbum();
		editing = false;
		renaming = false;
		void load(albumId);
	});

	/**
	 * @template T
	 * @param {(id: string) => Promise<T>} action
	 * @param {string} [done]
	 * @param {(result: T) => void} [apply]
	 */
	async function run(action, done = '', apply) {
		if (busy) return;
		const current = albumRevision;
		const id = albumId;
		busy = true;
		notice = '';
		try {
			const result = await action(id);
			if (current !== albumRevision) return;
			apply?.(result);
			notice = done;
			await load(id);
		} catch (err) {
			if (current !== albumRevision) return;
			notice = describe(err);
			// The album may have changed since it was opened: entries added elsewhere, gone or hidden.
			await load(id);
		} finally {
			if (current === albumRevision) busy = false;
		}
	}

	// One moment on its own pauses at its end; "Play album" goes on to the
	// next moment each time one ends.
	/** @param {MomentEntry} entry @param {boolean} [playThrough] */
	function play(entry, playThrough = false) {
		const index = playable.indexOf(entry);
		if (index === -1) return;
		openViewer(
			playable.map((item) => ({ url: item.mediaUrl, type: 'video', startTime: item.start, endTime: item.end })),
			index,
			{ playThrough }
		);
	}

	/** @param {MomentEntry} entry */
	function saveEntry(entry) {
		const submitted = { ...drafts[entry.id] };
		void run(
			(id) => updateMoment(id, entry.id, { ...submitted, title: submitted.title.trim() || null }),
			'Moment saved.',
			({ entry: saved }) => {
				const draft = drafts[entry.id];
				if (!album?.entries || !draft) return;
				// Only edits made after submitting this row remain unsaved.
				drafts[entry.id] = rebaseDraft(draftFor(saved), draft, submitted);
				album.entries = album.entries.map((item) => item.id === entry.id ? { ...item, ...saved } : item);
			}
		);
	}

	/** @param {number} from @param {number} to */
	function move(from, to) {
		if (!album || to < 0 || to >= entries.length) return;
		const ids = entries.map((entry) => entry.id);
		const [moved] = ids.splice(from, 1);
		ids.splice(to, 0, moved);
		void run((id) => reorderMoments(id, ids));
	}

	/** @param {MomentEntry} entry */
	function remove(entry) {
		if (!window.confirm(`Remove the moment ${formatClock(entry.start)} – ${formatClock(entry.end)} from this album?`)) return;
		void run((id) => removeMoment(id, entry.id), 'Moment removed.');
	}

	/** @param {SubmitEvent} event */
	function rename(event) {
		event.preventDefault();
		const submitted = newName;
		void run((id) => renameMomentAlbum(id, submitted.trim()), 'Album renamed.', () => {
			if (newName === submitted) renaming = false;
		});
	}

	async function removeAlbum() {
		if (!album || !window.confirm(`Delete the album “${album.name}”? The videos themselves are not deleted.`)) return;
		const current = albumRevision;
		busy = true;
		try {
			await deleteMomentAlbum(album.id);
			if (current === albumRevision) await goto('/albums');
		} catch (err) {
			if (current === albumRevision) notice = describe(err);
		} finally {
			if (current === albumRevision) busy = false;
		}
	}

	onMount(() => {
		const reload = () => void load(albumId);
		const locked = () => {
			resetAlbum();
			reload();
		};
		window.addEventListener('rollcall-vault-locked', locked);
		window.addEventListener('rollcall-media-changed', reload);
		return () => {
			revision++;
			albumRevision++;
			window.removeEventListener('rollcall-vault-locked', locked);
			window.removeEventListener('rollcall-media-changed', reload);
		};
	});
</script>

<svelte:head><title>{album ? `${album.name} · Moment album` : 'Moment album'} · Rollcall</title></svelte:head>
<main>
	<p><a href="/albums">← Albums</a></p>
	{#if album}
		<section class="review-header">
			<div>
				{#if renaming}
					<form class="moment-album-rename" onsubmit={rename}>
						<label for="moment-album-rename">Album name</label>
						<input id="moment-album-rename" type="text" maxlength="120" required bind:value={newName} />
						<button type="submit" class="primary-action" disabled={busy}>Save</button>
						<button type="button" onclick={() => (renaming = false)}>Cancel</button>
					</form>
				{:else}
					<h2>{album.name}</h2>
				{/if}
				<p>{entries.length} moment{entries.length === 1 ? '' : 's'}. "Play album" plays them in order; a single moment pauses at its end.</p>
			</div>
			<div class="maintenance-header-actions">
				{#if playable.length}<button type="button" class="primary-action" onclick={() => play(playable[0], true)}>Play album</button>{/if}
				<button type="button" disabled={busy || loading} onclick={toggleEditing}>{editing ? 'Done editing' : 'Edit album'}</button>
				{#if editing}
					{#if !renaming}<button type="button" onclick={() => { newName = album?.name || ''; renaming = true; }}>Rename</button>{/if}
					<button type="button" class="danger" disabled={busy} onclick={removeAlbum}>Delete album</button>
				{/if}
			</div>
		</section>
		{#if notice}<p class="moment-album-notice" role="status">{notice}</p>{/if}
		{#if refreshError}<p class="moment-album-notice" role="alert">{refreshError}</p>{/if}
		{#if !entries.length}
			<p class="empty-state">No moments yet. Open a video, press ✂ and save a moment to this album.</p>
		{:else}
			<ol class="moment-entries" aria-label="Moments">
				{#each entries as entry, index (entry.id)}
					<li class="moment-entry" class:is-missing={entry.missing}>
						{#if entry.missing}
							<div class="moment-entry-thumb moment-entry-missing">Source no longer in the library</div>
						{:else}
							<button type="button" class="moment-entry-thumb" aria-label={`Play moment ${index + 1}, ${formatClock(entry.start)} to ${formatClock(entry.end)}`} onclick={() => play(entry)}>
								<img src={momentThumbUrl(entry.mediaUrl, entry.start)} alt="" loading="lazy" />
								<span>▶ {formatClock(entry.start)} – {formatClock(entry.end)}</span>
							</button>
						{/if}
						{#if editing && drafts[entry.id]}
							<div class="moment-entry-fields">
								<label>Title
									<input type="text" maxlength="200" placeholder="Untitled moment" bind:value={drafts[entry.id].title} />
								</label>
								<label>Start (s)
									<input type="number" min="0" step="0.1" bind:value={drafts[entry.id].start} />
								</label>
								<label>End (s)
									<input type="number" min="0" step="0.1" bind:value={drafts[entry.id].end} />
								</label>
							</div>
							<div class="moment-entry-actions">
								<button type="button" class="primary-action" disabled={busy || !changed(entry)} onclick={() => saveEntry(entry)}>Save</button>
								<button type="button" aria-label={`Move moment ${index + 1} up`} disabled={busy || index === 0} onclick={() => move(index, index - 1)}>↑</button>
								<button type="button" aria-label={`Move moment ${index + 1} down`} disabled={busy || index === entries.length - 1} onclick={() => move(index, index + 1)}>↓</button>
								<button type="button" class="danger" disabled={busy} onclick={() => remove(entry)}>Remove</button>
							</div>
						{:else}
							<div class="moment-entry-info">
								<strong>{entry.title || 'Untitled moment'}</strong>
								{#if entry.missing}<p>{formatClock(entry.start)} – {formatClock(entry.end)}</p>{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	{:else if loading}
		<p class="empty-state" role="status">Loading album…</p>
	{:else}
		<p class="empty-state" role="alert">{message}</p>
	{/if}
</main>

<style>
	.moment-album-rename {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.moment-entries {
		display: grid;
		gap: 12px;
		padding: 0;
		list-style: none;
	}
	.moment-entry {
		display: grid;
		grid-template-columns: 160px 1fr;
		gap: 12px;
		padding: 12px;
		background: var(--card-bg);
		border: 1px solid var(--border);
		border-radius: 10px;
	}
	.moment-entry-thumb {
		position: relative;
		grid-row: span 2;
		width: 160px;
		aspect-ratio: 16 / 9;
		padding: 0;
		overflow: hidden;
		border-radius: 6px;
		background: var(--border);
	}
	.moment-entry-thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.moment-entry-thumb span {
		position: absolute;
		left: 6px;
		bottom: 6px;
		padding: 1px 6px;
		border-radius: 999px;
		background: rgba(0, 0, 0, 0.7);
		color: #fff;
		font-size: 10px;
	}
	.moment-entry-missing {
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 8px;
		color: var(--muted);
		font-size: 11px;
		text-align: center;
	}
	.moment-entry-fields {
		display: grid;
		grid-template-columns: 2fr 1fr 1fr;
		gap: 10px;
	}
	.moment-entry-fields label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		color: var(--muted);
		font-size: 11px;
	}
	.moment-entry-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	@media (max-width: 640px) {
		.moment-entry {
			grid-template-columns: 1fr;
		}
		.moment-entry-thumb {
			width: 100%;
			grid-row: auto;
		}
		.moment-entry-fields {
			grid-template-columns: 1fr 1fr;
		}
		.moment-entry-fields label:first-child {
			grid-column: span 2;
		}
	}
</style>
