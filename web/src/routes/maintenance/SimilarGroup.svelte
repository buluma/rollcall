<script module>
	/** @typedef {import('#lib/media-viewer.svelte.js').ViewerFile & {distance?: number, match?: 'edited' | 'mirrored'}} ShotFile */
	/** @typedef {{url: string, added: number}} Keeper The user's choice, and how many photos joined the group after it. */
	/** @typedef {{files: ShotFile[], keeper?: Keeper}} ShotGroup */
</script>

<script>
	// One group of similar shots, and which photo of it to keep (RC-158).
	import { onDestroy, untrack } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';

	/** @typedef {{state: 'comparing', done: number, total: number} | {state: 'recommended', url: string, reason: string} | {state: 'tie', tied: string[], reason: string} | {state: 'nothing-to-compare'}} Comparison */
	/** @type {{group: ShotGroup, onopen: (index: number) => void}} */
	let { group, onopen } = $props();

	/** Copies and videos do not compete. @param {ShotFile} file */
	const isShot = (file) => file.type === 'image' && !file.match;
	const canCompare = $derived(group.files.filter(isShot).length > 1);
	let keeper = $state(untrack(() => group.keeper ?? null));
	let result = $state(/** @type {Comparison | null} */ (null));
	let message = $state(''), comparing = $state(false), saving = $state(false);
	let alive = true;
	onDestroy(() => { alive = false; });

	const choiceText = $derived(!keeper ? '' : keeper.added ? `You chose a photo to keep. ${keeper.added === 1 ? '1 photo has' : `${keeper.added} photos have`} joined the group since.` : 'You chose a photo to keep.');

	/** @template T @param {string} path @param {object} body @returns {Promise<T>} */
	const post = (path, body) => requestJson(`/api/media/similar-shots/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

	/** @param {Comparison} data */
	function describe(data) {
		if (data.state === 'comparing') return `Comparing photos: ${data.done} of ${data.total}`;
		if (data.state === 'recommended') return `Suggested photo to keep: ${data.reason}`;
		if (data.state === 'tie') return `${data.tied.length} photos are too close to call. ${data.reason}`;
		return 'Fewer than two photos of this group are left to compare.';
	}
	async function suggest() {
		comparing = true; result = null; message = 'Comparing photos…';
		try {
			// Each call scores one photo, so leaving the page or locking the Vault stops the work.
			do {
				/** @type {Comparison} */
				const data = await post('compare', { url: group.files[0].url });
				if (!alive) return;
				result = data; message = describe(data);
			} while (result.state === 'comparing');
		} catch (err) { result = null; message = /** @type {Error} */ (err).message; }
		finally { comparing = false; }
	}
	/** @param {string} url @param {boolean} keep */
	async function choose(url, keep) {
		saving = true;
		try { keeper = (await /** @type {Promise<{keeper: Keeper | null}>} */ (post('keeper', { url, keep }))).keeper; }
		catch (err) { message = /** @type {Error} */ (err).message; }
		finally { saving = false; }
	}
	/** @param {string} url */
	function markOf(url) {
		if (keeper?.url === url) return 'Your choice';
		if (result?.state === 'recommended' && result.url === url) return 'Suggested';
		if (result?.state === 'tie' && result.tied.includes(url)) return 'Too close to call';
		return '';
	}
</script>

<div class="similar-shot-group">
	{#each group.files as file, index (file.url)}
		{@const mark = markOf(file.url)}
		{@const name = file.url.split('/').pop()}
		<div class="shot" class:marked={mark && mark !== 'Too close to call'}>
			<button type="button" onclick={() => onopen(index)}><img src={file.url.replace(/^\/media-files\//, '/api/media/thumb/')} alt={name} loading="lazy" /><span>{file.match === 'mirrored' ? 'Possible mirrored copy' : file.match === 'edited' ? 'Possible cropped or edited copy' : `Difference from first: ${file.distance}/64`}</span></button>
			{#if canCompare && isShot(file)}
				<button type="button" class="choose" disabled={saving} aria-label={keeper?.url === file.url ? `Clear choice of ${name}` : `Keep ${name}`} onclick={() => choose(file.url, keeper?.url !== file.url)}>{keeper?.url === file.url ? 'Clear choice' : 'Keep this one'}</button>
			{/if}
			{#if mark}<strong>{mark}</strong>{/if}
		</div>
	{/each}
	{#if canCompare}
		<div class="advice">
			<button type="button" class="choose" disabled={comparing} onclick={suggest}>Suggest which to keep</button>
			<p role="status">{[choiceText, message].filter(Boolean).join(' ')}</p>
		</div>
	{/if}
</div>

<style>
	.shot { display:flex; flex-direction:column; align-items:center; width:168px; max-width:100%; border:1px solid transparent; border-radius:8px; }
	.shot.marked { border-color:var(--accent); }
	.shot strong { padding:4px 0 8px; font-size:12px; }
	.similar-shot-group .choose:not(:disabled) { background:#202020; border-color:#444; color:#eee; }
	.advice { flex-basis:100%; display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; }
	.advice .choose { width:auto; }
	.advice p { margin:0; flex:1 1 300px; }
</style>
