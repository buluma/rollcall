<script>
	import { onMount } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';
	/** @typedef {{running?: boolean, username?: string, done: number, total: number, downloaded?: number, skipped?: number, failed?: number}} ProfileProgress */
	/** @typedef {{ok?: boolean, startedAt: string | number, trigger?: string, username?: string, downloaded?: number, skipped?: number, failed?: number, error?: string}} DownloadRun */
	/** @typedef {{running?: boolean, error?: string | null, sidecar?: string}} IndexStatus */
	/** @type {HTMLDialogElement} */
	let dialog;
	/** @type {HTMLInputElement | undefined} */
	let uploadInput;
	/** @param {unknown} err */
	const errorText = (err) => /** @type {Error} */ (err).message;
	let uploadBusy = $state(false), uploadStatus = $state(''), url = $state(''), quality = $state(''), downloadBusy = $state(false), downloadStatus = $state('');
	// Empty sends no limit, so the server default (100 newest posts) applies; the server clamps to its own ceiling.
	let profileLimit = $state(/** @type {number | null} */ (null));
	let username = $state(''), profileBusy = $state(false), profileStatus = $state(''), progress = $state(/** @type {ProfileProgress | null} */ (null)), historyOpen = $state(false), history = $state(/** @type {DownloadRun[]} */ ([])), historyStatus = $state(''), scanBusy = $state(false), scanStatus = $state('');
	/** @type {ReturnType<typeof setInterval> | undefined} */
	let progressTimer;
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let indexTimer;
	let alive = true;
	/** @param {string} path @param {unknown} body */
	const post = (path, body) => requestJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	function changed() { window.dispatchEvent(new Event('rollcall-media-changed')); }
	function open() { if (!dialog.open) { dialog.showModal(); uploadInput?.focus(); } }
	function close() { dialog.close(); }
	async function pollIndex(retries = 0) {
		try { /** @type {IndexStatus} */ const status = await requestJson('/api/media/index-status'); if (!alive) return; if (!status.running) { scanBusy = false; scanStatus = status.error ? `Indexing failed: ${status.error}` : 'Indexing complete.'; changed(); return; } retries = 0; }
		catch { if (++retries > 5) { scanBusy = false; scanStatus = 'Could not confirm indexing finished. Check system status.'; return; } }
		indexTimer = setTimeout(() => void pollIndex(retries), 2000);
	}
	// Says whether face detection can start, as the legacy upload did: the
	// media is browsable either way, but People only fill in once it runs.
	/** @param {string} saved @param {boolean} hidden */
	async function indexingNote(saved, hidden) {
		const browse = hidden ? '' : ' Your media is available to browse.';
		try {
			/** @type {IndexStatus} */
			const status = await requestJson('/api/media/index-status');
			if (status.sidecar !== 'ok') return `${saved} Waiting for the face detection service.${browse}`;
			if (status.running) return `${saved} Face detection is running. People will appear as indexing completes.`;
			return `${saved} Queued for face detection.`;
		} catch {
			return `${saved} Face detection status is unavailable.${browse}`;
		}
	}
	function watchIndex() { clearTimeout(indexTimer); scanBusy = true; scanStatus = 'Indexing…'; void pollIndex(); }
	// A file the Library already had is moved to the Vault rather than saved
	// again (RC-126). Say so, or it seems to vanish from the Library.
	/** @param {{total: number, uploaded?: {movedFromLibrary?: boolean}[]}} result */
	function uploadSummary(result) {
		/** @param {number} n */
		const count = (n) => `${n} file${n === 1 ? '' : 's'}`;
		const moved = (result.uploaded || []).filter((file) => file.movedFromLibrary).length;
		const saved = result.total - moved;
		const parts = [];
		if (saved || !moved) parts.push(`${count(saved)} uploaded and saved to the Vault.`);
		if (moved) parts.push(`${count(moved)} ${moved === 1 ? 'was' : 'were'} already in the Library and moved to the Vault.`);
		return { message: parts.join(' '), onlyMoved: moved > 0 && !saved };
	}
	// Uploads are Vault items, so a locked Vault hides them straight away.
	async function vaultLocked() {
		try {
			/** @type {{configured?: boolean, unlocked?: boolean}} */
			const status = await requestJson('/api/vault/status');
			return Boolean(status.configured && !status.unlocked);
		} catch {
			// The upload itself succeeded; only the unlock hint is left out.
			return false;
		}
	}
	async function upload() {
		const files = Array.from(uploadInput?.files || []); if (!files.length) { uploadStatus = 'Choose at least one image or video first.'; return; }
		uploadBusy = true; uploadStatus = `Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`;
		try { const body = new FormData(); for (const file of files) body.append('files', file, file.name); /** @type {{total: number}} */ const result = await requestJson('/api/media/upload', { method: 'POST', body }); const { message, onlyMoved } = uploadSummary(result); uploadStatus = message; /** @type {HTMLInputElement} */ (uploadInput).value = ''; changed(); const hidden = await vaultLocked(); const saved = hidden ? `${message} Unlock the Vault to see ${result.total === 1 ? 'it' : 'them'}.` : message; uploadStatus = saved; if (onlyMoved) return; uploadStatus = await indexingNote(saved, hidden); watchIndex(); }
		catch (err) { uploadStatus = `Upload failed: ${errorText(err)}`; } finally { uploadBusy = false; }
	}
	async function download() {
		if (!url.trim() || downloadBusy) return; downloadBusy = true; downloadStatus = 'Downloading…';
		try { /** @type {{files?: unknown[]}} */ const result = await post('/tiktok/download', { url: url.trim(), quality: quality || undefined }); const count = result.files?.length || 0; downloadStatus = `Saved ${count} file${count === 1 ? '' : 's'}, indexing…`; url = ''; changed(); watchIndex(); }
		catch (err) { downloadStatus = `Download failed: ${errorText(err)}`; } finally { downloadBusy = false; }
	}
	async function downloadProfile() {
		const handle = username.trim(); if (!handle || profileBusy) return; profileBusy = true; profileStatus = `Downloading @${handle}'s profile…`; let active = true;
		progressTimer = setInterval(async () => { try { /** @type {ProfileProgress} */ const result = await requestJson('/tiktok/download-profile/status'); if (active && alive && result.running && result.username === handle) { progress = result; profileStatus = `Downloading @${handle}'s profile… ${result.done}/${result.total} (${result.downloaded} new, ${result.skipped} skipped${result.failed ? `, ${result.failed} failed` : ''})`; } } catch { /* The download request reports failures. */ } }, 1000);
		try { /** @type {{username: string, downloaded: number, skipped: number, failed?: unknown[]}} */ const result = await post('/tiktok/download-profile', { username: handle, limit: profileLimit || undefined, quality: quality || undefined }); active = false; profileStatus = `@${result.username}: downloaded ${result.downloaded}, skipped ${result.skipped} already-saved${result.failed?.length ? `, ${result.failed.length} failed` : ''}.`; if (result.downloaded > 0) { changed(); watchIndex(); } }
		catch (err) { active = false; profileStatus = `Profile download failed: ${errorText(err)}`; } finally { clearInterval(progressTimer); progress = null; profileBusy = false; }
	}
	let historyRevision = 0;
	function locked() { historyRevision++; historyOpen = false; history = []; historyStatus = ''; progress = null; }
	async function toggleHistory() { const revision = ++historyRevision; historyOpen = !historyOpen; if (!historyOpen) return; historyStatus = 'Loading…'; try { /** @type {{runs?: DownloadRun[]}} */ const data = await requestJson('/tiktok/download-history'); if (revision !== historyRevision) return; history = data.runs || []; historyStatus = history.length ? '' : 'No runs yet.'; } catch (err) { if (revision !== historyRevision) return; historyStatus = `Couldn't load run history: ${errorText(err)}`; history = []; } }
	async function scan() { if (scanBusy) return; scanBusy = true; try { /** @type {{total: number}} */ const result = await requestJson('/api/media/index-faces', { method: 'POST' }); scanStatus = `Indexing started: ${result.total} files queued…`; watchIndex(); } catch (err) { scanStatus = `Could not start indexing: ${errorText(err)}`; scanBusy = false; } }
	onMount(() => { window.addEventListener('rollcall-vault-locked', locked); window.addEventListener('rollcall-add-media', open); return () => { alive = false; clearInterval(progressTimer); clearTimeout(indexTimer); window.removeEventListener('rollcall-vault-locked', locked); window.removeEventListener('rollcall-add-media', open); }; });
</script>
<dialog bind:this={dialog} aria-labelledby="add-media-title" onclick={(event) => { if (event.target === dialog) close(); }}>
	<div class="app-dialog-header"><div><h2 id="add-media-title">Add media</h2><p>Upload photos and videos, or choose another import source.</p></div><button class="dialog-close" type="button" aria-label="Close add media dialog" onclick={close}>×</button></div>
	<section class="add-media-section"><h3>Upload from this device</h3><p>Select images or videos from your browser. They will be saved to the Vault and indexed automatically.</p><div class="download-bar"><input bind:this={uploadInput} type="file" accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime,video/x-matroska" multiple aria-label="Images and videos to upload" disabled={uploadBusy} /><button type="button" disabled={uploadBusy} onclick={upload}>Upload files</button></div><span class="download-status" role="status">{uploadStatus}</span></section>
	<details class="add-media-section"><summary>TikTok link</summary><form class="download-bar" onsubmit={(event) => { event.preventDefault(); void download(); }}><input type="url" placeholder="Paste a TikTok video or photo link…" aria-label="TikTok video or photo link" bind:value={url} required /><select aria-label="Download quality" bind:value={quality}><option value="">Standard quality</option><option value="hd">HD quality</option></select><button disabled={downloadBusy}>Download</button></form><span class="download-status" role="status">{downloadStatus}</span></details>
	<details class="add-media-section"><summary>TikTok profile</summary><form class="download-bar" onsubmit={(event) => { event.preventDefault(); void downloadProfile(); }}><input type="text" placeholder="Username, without @" aria-label="TikTok username" bind:value={username} required /><input class="profile-limit" type="number" min="1" max="1000" step="1" placeholder="100 posts" aria-label="Newest posts to check" title="Newest posts to check (default 100, up to 1000 when yt-dlp lists posts)" bind:value={profileLimit} /><button disabled={profileBusy}>Download profile</button></form><div class="download-status-row"><span class="download-status" role="status">{profileStatus}</span>{#if progress}<progress max={progress.total} value={progress.done}></progress>{/if}<button type="button" class="link-btn" aria-expanded={historyOpen} onclick={toggleHistory}>Recent runs</button></div>{#if historyOpen}<ul class="download-history-list">{#if historyStatus}<li>{historyStatus}</li>{/if}{#each history as run}<li class:failed={!run.ok}>{new Date(run.startedAt).toLocaleString()} — {run.trigger === 'favorites' ? run.username : `@${run.username}`}: {run.downloaded} new, {run.skipped} skipped{run.failed ? `, ${run.failed} failed` : ''}{run.error ? ` — ${run.error}` : ''}</li>{/each}</ul>{/if}</details>
	<details class="add-media-section"><summary>Media folder</summary><p>Find and index files already in your configured media folder.</p><button type="button" disabled={scanBusy} onclick={scan}>Scan &amp; index media</button></details><p role="status">{scanStatus}</p>
</dialog>
<style>
	dialog { width:min(640px, calc(100% - 32px)); max-height:calc(100dvh - 48px); margin:auto; padding:20px; overflow-y:auto; color:var(--text); background:var(--card-bg); border:1px solid var(--border); border-radius:12px; box-shadow:0 12px 40px rgba(0,0,0,.3); }
	dialog::backdrop { background:rgba(0,0,0,.5); }
	.download-bar input { min-width:0; }
</style>
