<script>
	import { onMount } from 'svelte';
	import { formatBytes } from '#lib/media-format.js';
	import { ApiError, notifyMediaChanged, requestJson } from '#lib/rollcall-api.js';
	/** @typedef {{id: string, name: string, type: string, size: number, deletedAt: number, expiresAt: number, available: boolean, reason?: string}} TrashItem */

	/** @type {TrashItem[]} */
	let items = $state.raw([]);
	let keepDays = $state(7), size = $state(0), autoDelete = $state(false), photos = $state(0);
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

	const plural = (/** @type {number} */ count) => `${count} file${count === 1 ? '' : 's'}`;
	const day = (/** @type {number} */ seconds) => new Date(seconds * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
	// Files that Rollcall removed by itself are kept for a day, so the hour matters.
	const time = (/** @type {number} */ seconds) => new Date(seconds * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
	const isCleared = (/** @type {TrashItem} */ item) => item.reason === 'recordings';
	const cleared = $derived(items.filter(isCleared).length);
	const chosen = $derived(items.filter(({ id }) => selected.includes(id)));
	const restorable = $derived(chosen.filter(({ available }) => available));

	function clear() {
		items = []; selected = []; failures = []; withoutPicture = []; size = 0; message = '';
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
			const trash = /** @type {{items: TrashItem[], size: number, keepDays: number, autoDelete: boolean, photos: number}} */ (await requestJson('/api/media/vault/trash'));
			if (id !== requestId) return;
			({ items, size, keepDays, autoDelete, photos } = trash);
			selected = selected.filter((item) => items.some((entry) => entry.id === item));
			locked = false;
		} catch (err) { if (id === requestId) showError(err); }
		finally { if (id === requestId) loading = false; }
	}
	/** @param {TrashItem[]} files */
	function remove(files) {
		const total = formatBytes(files.reduce((sum, file) => sum + (file.available ? file.size : 0), 0));
		if (window.confirm(`Delete ${files.length === 1 ? `"${files[0].name}"` : plural(files.length)} (${total}) for good? This cannot be undone.`)) void run('delete', files);
	}
	// Deletes what is listed, so a file trashed since then is kept.
	function empty() {
		if (window.confirm(`Empty the trash? This deletes ${plural(items.length)} (${formatBytes(size)}) for good and cannot be undone.`)) void run('delete', items);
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
		<p class="about">Deleted Vault files can be restored for {keepDays} days. {autoDelete ? 'After that, Rollcall deletes them for good within about a day.' : 'After that they stay until you or a cleanup job deletes them for good; Rollcall does not do that by itself.'}{photos ? ` On a video's last day here, Rollcall first saves up to ${photos === 1 ? '1 photo' : `${photos} photos`} from it to the Vault, leaving out pictures you already have. If that does not work, the video stays. Deleting a video by hand saves no photos.` : ''}{cleared ? ` Rollcall moved ${plural(cleared)} here by itself, because recordings took up too much of the Vault. Those are kept for 1 day. Restore one to keep it: Rollcall then leaves it alone for 30 days, and for good once it is a favourite.` : ''} Only Vault files come here: deleting a Library file is permanent.</p>
		{#if error}<p role="alert">{error}</p>{/if}
		{#if message}<p role="status">{message}</p>{/if}
		{#if failures.length}
			<div role="alert"><p>{plural(failures.length)} could not be {failedTo}:</p><ul>{#each failures as failure, index (index)}<li>{failure.name}: {failure.error}</li>{/each}</ul></div>
		{/if}
		{#if items.length}
			<div class="trash-actions">
				<label><input type="checkbox" checked={selected.length === items.length} disabled={Boolean(busy)} onchange={(event) => (selected = event.currentTarget.checked ? items.map(({ id }) => id) : [])} /> Select all</label>
				<span role="status">{selected.length ? `${selected.length} of ${plural(items.length)} selected` : `${plural(items.length)} · ${formatBytes(size)}`}</span>
				<button type="button" disabled={Boolean(busy) || !restorable.length} onclick={() => run('restore', restorable)}>{busy === 'restore' ? 'Restoring…' : 'Restore selected'}</button>
				<button type="button" class="danger" disabled={Boolean(busy) || !chosen.length} onclick={() => remove(chosen)}>{busy === 'delete' ? 'Deleting…' : 'Delete selected for good'}</button>
				<button type="button" class="danger empty" disabled={Boolean(busy)} onclick={empty}>Empty trash</button>
			</div>
			<ul class="trash-grid" aria-label="Deleted Vault files">
				{#each items as item (item.id)}
					<li>
						<label>
							<span class="picture">
								{#if item.available && !withoutPicture.includes(item.id)}<img src={`/api/media/vault/trash/${encodeURIComponent(item.id)}/thumb`} alt="" loading="lazy" onerror={() => (withoutPicture = [...withoutPicture, item.id])} />{:else}<span>No picture</span>{/if}
								<input type="checkbox" aria-label={`Select ${item.name}`} value={item.id} disabled={Boolean(busy)} bind:group={selected} />
							</span>
							<strong>{item.name}</strong>
						</label>
						<p>{item.type === 'video' ? 'Video' : 'Photo'} · {formatBytes(item.size)}<br />{isCleared(item) ? 'Removed by Rollcall to free up space' : 'Deleted'} {day(item.deletedAt)}<br />{item.available ? `Kept until ${isCleared(item) ? time(item.expiresAt) : day(item.expiresAt)}` : 'Its recovery copy is missing, so it cannot be restored'}</p>
						<div class="item-actions">
							{#if item.available}<button type="button" class="secondary" disabled={Boolean(busy)} aria-label={`Restore ${item.name}`} onclick={() => run('restore', [item])}>Restore</button>{/if}
							<button type="button" class="danger" disabled={Boolean(busy)} aria-label={`Delete ${item.name} permanently`} onclick={() => remove([item])}>Delete permanently</button>
						</div>
					</li>
				{/each}
			</ul>
		{:else if loading}<p role="status">Loading…</p>
		{:else if !error}<p class="empty-state">The trash is empty.</p>{/if}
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
</style>
