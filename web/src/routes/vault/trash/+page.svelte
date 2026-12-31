<script>
	import { onMount, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import PhotoSetBadge from '#lib/PhotoSetBadge.svelte';
	import PhotoSetPanel from '#lib/PhotoSetPanel.svelte';
	import SizeFilter from '#lib/SizeFilter.svelte';
	import { hasSize } from '#lib/file-size.js';
	import { photoSetJob, refreshPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { trashVideoUrl } from '#lib/photo-set.js';
	import { formatBytes } from '#lib/media-format.js';
	import { ApiError, notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';
	/** @typedef {{id: string, name: string, type: string, size: number, deletedAt: number, expiresAt: number, available: boolean, reason?: string, copy?: 'waiting' | 'done'}} TrashItem */

	/** @type {TrashItem[]} */
	let items = $state.raw([]);
	let keepDays = $state(7), autoDelete = $state(false), photos = $state(0);
	/** @type {string[]} */
	let selected = $state([]);
	let loading = $state(true), locked = $state(false), busy = $state('');
	let error = $state(''), message = $state('');
	/** @type {{name: string, error: string}[]} */
	let failures = $state.raw([]);
	let failedTo = $state('');
	/** @type {string[]} */
	let withoutPicture = $state([]);
	let requestId = 0;
	/** @type {import('#lib/search-filters.js').SizeRange} */
	let sizes = $state.raw({ minMb: null, maxMb: null });
	// The video whose photo set is open. `existingOnly` starts none by itself.
	/** @type {{item: TrashItem, existingOnly: boolean} | null} */
	let photoSet = $state.raw(null);
	/** @type {HTMLDialogElement | undefined} */
	let dialog = $state();

	const plural = (/** @type {number} */ count) => `${count} file${count === 1 ? '' : 's'}`;
	const day = (/** @type {number} */ seconds) => new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
	// Files that Rollcall removed by itself are kept for a day, so the hour matters.
	const time = (/** @type {number} */ seconds) => new Date(seconds * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	const isCleared = (/** @type {TrashItem} */ item) => item.reason === 'recordings';
	const cleared = $derived(items.filter(isCleared).length);
	const isFiltered = $derived(sizes.minMb !== null || sizes.maxMb !== null);
	const shown = $derived(items.filter((item) => hasSize(item, sizes)));
	const chosen = $derived(shown.filter(({ id }) => selected.includes(id)));
	const restorable = $derived(chosen.filter(({ available }) => available));

	const totalSize = (/** @type {TrashItem[]} */ files) => formatBytes(files.reduce((sum, file) => sum + (file.available ? file.size || 0 : 0), 0));

	function clear() {
		items = []; selected = []; failures = []; withoutPicture = []; message = ''; photoSet = null;
	}
	// What the filter hides must not be restored or deleted along with the rest.
	/** @param {import('#lib/search-filters.js').SizeRange} range */
	function changeSizes(range) {
		sizes = range;
		selected = chosen.map(({ id }) => id);
	}
	/** @param {TrashItem} item */
	function openPhotoSet(item, existingOnly = false) {
		photoSet = { item, existingOnly };
	}
	function closePhotoSet() {
		dialog?.close();
		photoSet = null;
	}
	$effect(() => { if (dialog && !dialog.open) dialog.showModal(); });
	// The sidebar's row of a photo set leads here.
	$effect(() => {
		const id = page.url.searchParams.get('photoSet');
		if (!id || loading) return;
		void untrack(() => openLinked(id));
	});
	/** @param {string} id */
	async function openLinked(id) {
		await goto('/vault/trash', { replace: true, reset: false });
		const find = () => items.find((entry) => entry.id === id);
		// It may have gone to the trash after this page was loaded.
		if (!find() && !locked) await load();
		const item = find();
		if (item) openPhotoSet(item, true);
		else if (!locked && !error) error = 'That video is no longer in the trash.';
	}
	/** @param {unknown} err */
	function showError(err) {
		if (err instanceof ApiError && err.status === 403) { clear(); locked = true; return; }
		error = /** @type {Error} */ (err).message;
	}
	async function load() {
		const id = ++requestId;
		loading = true; error = '';
		try {
			const trash = /** @type {{items: TrashItem[], keepDays: number, autoDelete: boolean, photos: number}} */ (await requestJson('/api/media/vault/trash'));
			if (id !== requestId) return;
			({ items, keepDays, autoDelete, photos } = trash);
			selected = selected.filter((item) => items.some((entry) => entry.id === item));
			locked = false;
		} catch (err) { if (id === requestId) showError(err); }
		finally { if (id === requestId) loading = false; }
	}
	// Says so when photos that nobody has looked at yet would go as well.
	/** @param {TrashItem[]} files */
	function unsavedPhotos(files) {
		const urls = files.map(({ id }) => trashVideoUrl(id));
		const count = photoSetJob.sets.filter((set) => set.state === 'ready' && set.photoCount && urls.includes(set.url)).length;
		return count ? ` Photos of ${count === 1 ? '1 video' : `${count} videos`} are waiting for your review and will be lost.` : '';
	}
	/** @param {TrashItem[]} files */
	function remove(files) {
		if (window.confirm(`Delete ${files.length === 1 ? `"${files[0].name}"` : plural(files.length)} (${totalSize(files)}) for good? This cannot be undone.${unsavedPhotos(files)}`)) void run('delete', files);
	}
	// Restoring is harmless by itself, so it only asks when photos would be lost.
	/** @param {TrashItem[]} files */
	function restore(files) {
		const lost = unsavedPhotos(files);
		if (!lost || window.confirm(`Restore ${files.length === 1 ? `"${files[0].name}"` : plural(files.length)}?${lost}`)) void run('restore', files);
	}
	// Deletes what is listed, so a file trashed since then is kept.
	function empty() {
		if (window.confirm(`Empty the trash? This deletes ${plural(items.length)} (${totalSize(items)}) for good and cannot be undone.${unsavedPhotos(items)}`)) void run('delete', items);
	}
	/** @param {'restore' | 'delete'} action @param {TrashItem[]} files */
	async function run(action, files) {
		if (!files.length || busy) return;
		busy = action; error = ''; message = ''; failures = [];
		const id = requestId;
		try {
			const { done, failed } = /** @type {{done: string[], failed: {id: string, error: string}[]}} */ (await requestJson(`/api/media/vault/trash/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: files.map((file) => file.id) }) }));
			// Locked meanwhile: nothing about these files may show again.
			if (id !== requestId) return;
			selected = selected.filter((item) => !done.includes(item));
			message = !done.length ? '' : action === 'restore' ? `Restored ${plural(done.length)} to the Vault. Faces come back after the next scan.` : `Deleted ${plural(done.length)} for good.`;
			failedTo = action === 'delete' ? 'deleted' : 'restored';
			failures = failed.map((item) => ({ name: files.find((file) => file.id === item.id)?.name || item.id, error: item.error }));
			if (done.length && action === 'restore') notifyMediaChanged();
			else if (done.length) void refreshPhotoSetJob();
			await load();
		} catch (err) { if (id === requestId) showError(err); }
		finally { busy = ''; }
	}
	onMount(() => {
		const lock = () => { requestId++; clear(); locked = true; loading = false; };
		window.addEventListener('rollcall-vault-locked', lock);
		void load();
		return () => { requestId++; window.removeEventListener('rollcall-vault-locked', lock); };
	});
</script>

<svelte:head><title>Vault trash · Rollcall</title></svelte:head>
<main>
	<p><a class="back" href="/vault">← Vault</a></p>
	{#if locked}
		<p role="status">The Vault is locked. <a href="/vault">Unlock it</a>, then open the trash again.</p>
	{:else}
		<p class="about">Deleted Vault files can be restored for {keepDays} days. {autoDelete ? 'After that, Rollcall deletes them for good within about a day.' : 'After that they stay until you or a cleanup job deletes them for good; Rollcall does not do that by itself.'}{photos ? ` On a video's last day here, Rollcall first saves up to ${photos === 1 ? '1 photo' : `${photos} photos`} from it to the Vault, leaving out pictures you already have, unless you saved photos from it here yourself. If that does not work, the video stays. Deleting a video by hand saves no photos.` : ''}{cleared ? ` Rollcall moved ${plural(cleared)} here by itself, because recordings took up too much of the Vault or were not made favourites in time. Those are kept for 1 day. Restore one to keep it: Rollcall then leaves it alone for 30 days, and for good once it is a favourite.` : ''} Only Vault files come here: deleting a Library file is permanent.</p>
		{#if error}<p role="alert">{error}</p>{/if}
		{#if message}<p role="status">{message}</p>{/if}
		{#if failures.length}
			<div role="alert"><p>{plural(failures.length)} could not be {failedTo}:</p><ul>{#each failures as failure, index (index)}<li>{failure.name}: {failure.error}</li>{/each}</ul></div>
		{/if}
		{#if items.length}
			<SizeFilter range={sizes} onchange={changeSizes} />
			<div class="trash-actions">
				<label><input type="checkbox" checked={Boolean(shown.length) && chosen.length === shown.length} disabled={Boolean(busy) || !shown.length} onchange={(event) => (selected = event.currentTarget.checked ? shown.map(({ id }) => id) : [])} /> Select all</label>
				<span role="status">{chosen.length ? `${chosen.length} of ${plural(shown.length)} selected` : `${isFiltered ? `${shown.length} of ` : ''}${plural(items.length)} · ${totalSize(shown)}`}</span>
				<button type="button" disabled={Boolean(busy) || !restorable.length} onclick={() => restore(restorable)}>{busy === 'restore' ? 'Restoring…' : 'Restore selected'}</button>
				<button type="button" class="danger" disabled={Boolean(busy) || !chosen.length} onclick={() => remove(chosen)}>{busy === 'delete' ? 'Deleting…' : 'Delete selected for good'}</button>
				<!-- It takes everything, so not while only some of it shows. -->
				{#if !isFiltered}<button type="button" class="danger empty" disabled={Boolean(busy)} onclick={empty}>Empty trash</button>{/if}
			</div>
			{#if !shown.length}<p class="empty-state">No files in the trash have this size.</p>{/if}
			<ul class="trash-grid" aria-label="Deleted Vault files">
				{#each shown as item (item.id)}
					<li>
						<label>
							<span class="picture">
								{#if item.available && !withoutPicture.includes(item.id)}<img src={`/api/media/vault/trash/${encodeURIComponent(item.id)}/thumb`} alt="" loading="lazy" onerror={() => (withoutPicture = [...withoutPicture, item.id])} />{:else}<span>No picture</span>{/if}
								<input type="checkbox" aria-label={`Select ${item.name}`} value={item.id} disabled={Boolean(busy)} bind:group={selected} />
								<PhotoSetBadge url={trashVideoUrl(item.id)} />
							</span>
							<strong>{item.name}</strong>
						</label>
						<p>{item.type === 'video' ? 'Video' : 'Photo'} · {formatBytes(item.size)}<br />{isCleared(item) ? 'Removed by Rollcall to free up space' : 'Deleted'} {day(item.deletedAt)}<br />{item.available ? `Kept until ${isCleared(item) ? time(item.expiresAt) : day(item.expiresAt)}` : 'Its recovery copy is missing, so it cannot be restored'}{#if item.copy}<br />{item.copy === 'done' ? 'Copied to Telegram' : 'Stays until Telegram has a copy'}{/if}</p>
						<div class="item-actions">
							{#if item.available && item.type === 'video'}<button type="button" class="secondary" disabled={Boolean(busy)} aria-label={`Photo set of ${item.name}`} onclick={() => openPhotoSet(item)}>Photo set</button>{/if}
							{#if item.available}<button type="button" class="secondary" disabled={Boolean(busy)} aria-label={`Restore ${item.name}`} onclick={() => restore([item])}>Restore</button>{/if}
							<button type="button" class="danger" disabled={Boolean(busy)} aria-label={`Delete ${item.name} permanently`} onclick={() => remove([item])}>Delete permanently</button>
						</div>
					</li>
				{/each}
			</ul>
		{:else if loading}<p role="status">Loading…</p>
		{:else if !error}<p class="empty-state">The trash is empty.</p>{/if}
		{#if photoSet}
			<dialog class="photo-set-dialog" aria-labelledby="trash-photo-set-title" bind:this={dialog} onclose={(event) => { if (event.currentTarget === dialog) photoSet = null; }}>
				<div class="photo-set-title">
					<h2 id="trash-photo-set-title">{photoSet.item.name}</h2>
					<button type="button" class="dialog-close" aria-label="Close photo set" onclick={closePhotoSet}>×</button>
				</div>
				{#key photoSet}<PhotoSetPanel file={{ url: trashVideoUrl(photoSet.item.id), type: 'video' }} existingOnly={photoSet.existingOnly} close={closePhotoSet} />{/key}
			</dialog>
		{/if}
	{/if}
</main>

<style>
	.back, main a { color:var(--accent); }
	.about { color:var(--muted); font-size:12px; line-height:1.6; }
	.trash-actions { display:flex; flex-wrap:wrap; align-items:center; gap:10px 14px; margin:16px 0; font-size:12px; }
	.trash-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(180px, 1fr)); gap:14px; margin:0; padding:0; list-style:none; }
	.trash-grid li { display:flex; flex-direction:column; gap:6px; padding:10px; border:1px solid var(--border); border-radius:10px; background:var(--card-bg); }
	.picture { position:relative; display:grid; place-items:center; aspect-ratio:1; margin-bottom:6px; overflow:hidden; border-radius:8px; background:var(--bg); color:var(--muted); font-size:11px; }
	.picture img { width:100%; height:100%; object-fit:cover; }
	.picture input { position:absolute; top:8px; left:8px; width:18px; height:18px; }
	.trash-grid strong { display:block; font-size:12px; overflow-wrap:anywhere; }
	.trash-grid p { margin:0; color:var(--muted); font-size:11px; line-height:1.6; }
	.item-actions { display:flex; flex-direction:column; gap:6px; margin-top:auto; }
	.empty { margin-left:auto; }
	/* The panel is made for the media viewer, which is dark in every theme. */
	.photo-set-dialog { box-sizing:border-box; width:min(720px, calc(100vw - 32px)); max-height:calc(100dvh - 32px); padding:0 20px 20px; overflow-y:auto; border:1px solid #303034; border-radius:12px; background:#141416; color:#f0f0f2; }
	.photo-set-dialog::backdrop { background:rgba(0, 0, 0, .7); }
	.photo-set-title { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 0; }
	.photo-set-dialog h2 { margin:0; font-size:14px; overflow-wrap:anywhere; }
	.photo-set-dialog :global(.photo-set-actions) { top:0; }
</style>
