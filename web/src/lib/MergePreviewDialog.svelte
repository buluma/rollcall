<script>
	import { requestJson } from '#lib/rollcall-api.js';

	// Shows both people's faces and what a merge will change before merging
	// one person into another. `onmerged(targetId)` runs after a successful
	// merge; `onclosed()` runs whenever the dialog closes.
	/** @typedef {{id?: string, cropUrl?: string}} PreviewFace */
	/** @typedef {{id: string, name?: string, total?: number, faceUrl?: string, faces?: PreviewFace[]}} PreviewPerson */
	/**
	 * @typedef {object} MergePlan
	 * @property {string} sourceId
	 * @property {string} targetId
	 * @property {PreviewPerson | null} source
	 * @property {PreviewPerson | null} target
	 * @property {boolean} loading
	 * @property {string} error
	 */
	/** @type {{onmerged?: (targetId: string) => unknown, onclosed?: () => unknown}} */
	let { onmerged, onclosed } = $props();

	const FACE_PREVIEW_LIMIT = 12;
	/** @type {HTMLDialogElement} */
	let dialog;
	/** @type {MergePlan | null} */
	let plan = $state(null);
	let submitting = $state(false);
	let revision = 0;

	/**
	 * @param {string} sourceId
	 * @param {string} targetId
	 */
	export async function open(sourceId, targetId) {
		const current = ++revision;
		plan = { sourceId, targetId, source: null, target: null, loading: true, error: '' };
		submitting = false;
		if (!dialog.open) dialog.showModal();
		try {
			/** @type {[PreviewPerson, PreviewPerson]} */
			const [source, target] = await Promise.all([
				requestJson(`/api/media/persons/${encodeURIComponent(sourceId)}?limit=1`),
				requestJson(`/api/media/persons/${encodeURIComponent(targetId)}?limit=1`)
			]);
			// `plan` is only reset to null by closed(), which also bumps `revision`.
			if (current === revision) plan = { .../** @type {MergePlan} */ (plan), source, target, loading: false };
		} catch (error) {
			if (current === revision) plan = { .../** @type {MergePlan} */ (plan), loading: false, error: /** @type {Error} */ (error).message || 'Could not load the merge preview.' };
		}
	}

	function close() {
		dialog?.close();
	}

	async function confirm() {
		if (!plan?.source || !plan?.target || submitting) return;
		submitting = true;
		// Bind completion to the plan being confirmed: `plan` may be cleared or
		// replaced by another preview before the PATCH returns.
		const { sourceId, targetId } = plan;
		const current = revision;
		try {
			await requestJson(`/api/media/persons/${encodeURIComponent(sourceId)}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mergeInto: targetId })
			});
			if (current === revision) close();
			await onmerged?.(targetId);
		} catch (error) {
			if (current !== revision) return;
			plan = { .../** @type {MergePlan} */ (plan), error: /** @type {Error} */ (error).message || 'Could not merge people.' };
			submitting = false;
		}
	}

	function closed() {
		revision++;
		plan = null;
		submitting = false;
		onclosed?.();
	}

	const label = (/** @type {PreviewPerson} */ person) => person.name || person.id;
</script>

<dialog class="merge-preview" aria-labelledby="merge-preview-title" bind:this={dialog} oncancel={(event) => { if (submitting) event.preventDefault(); }} onclose={closed}>
	<h2 id="merge-preview-title">Preview person merge</h2>
	{#if plan?.loading}
		<p role="status">Loading faces and merge impact…</p>
	{:else if plan?.source && plan?.target}
		<div class="merge-preview-people">
			{#each [{ title: 'Keep', person: plan.target }, { title: 'Merge into target', person: plan.source }] as item, index (`${index}-${item.person.id}`)}
				{@const faces = item.person.faces || []}
				<section>
					<h3>{item.title}: {label(item.person)}</h3>
					<p>{faces.length} faces · {item.person.total || 0} media items</p>
					<div class="merge-preview-faces">
						{#each faces.slice(0, FACE_PREVIEW_LIMIT) as face (face.id || face.cropUrl)}
							{#if face.cropUrl}<img src={face.cropUrl} alt={`Face from ${label(item.person)}`} loading="lazy" />{/if}
						{/each}
						{#if !faces.length && item.person.faceUrl}<img src={item.person.faceUrl} alt={label(item.person)} loading="lazy" />{/if}
					</div>
					{#if faces.length > FACE_PREVIEW_LIMIT}<p>Showing {FACE_PREVIEW_LIMIT} of {faces.length} faces.</p>{/if}
				</section>
			{/each}
		</div>
		<p>
			1 source person will be removed. {label(plan.target)} will keep its name and identity, receive their faces ({(plan.target.faces?.length || 0) + (plan.source.faces?.length || 0)} total), and combine media links without deleting files. Favorites carry over; the cover may change unless pinned. This cannot be undone.
		</p>
	{/if}
	{#if plan?.error}<p class="auth-error" role="alert">{plan.error}</p>{/if}
	<div class="merge-preview-actions">
		<button type="button" class="secondary-action" onclick={close} disabled={submitting}>Cancel</button>
		<button type="button" onclick={confirm} disabled={submitting || !plan?.source || !plan?.target}>
			{submitting ? 'Merging…' : 'Confirm merge'}
		</button>
	</div>
</dialog>
