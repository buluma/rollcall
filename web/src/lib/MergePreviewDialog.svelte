<script>
	import MatchEvidence from '#lib/MatchEvidence.svelte';
	import { requestJson } from '#lib/rollcall-api.js';

	// Shows the target's and every source person's faces and what a merge will
	// change before merging one or more people into another. Sources merge one
	// at a time and stop on the first error. `onmerged(outcome)` runs once
	// merging stops after at least one source merged, including a partial bulk
	// merge (`outcome.error` set); when nothing merged the error stays in the
	// dialog. `onclosed()` runs whenever the dialog closes.
	/** @typedef {{id?: string, cropUrl?: string}} PreviewFace */
	/** @typedef {{id: string, name?: string, total?: number, faceUrl?: string, faces?: PreviewFace[]}} PreviewPerson */
	/**
	 * @typedef {object} MergePlan
	 * @property {string[]} sourceIds
	 * @property {string} targetId
	 * @property {PreviewPerson[]} sources
	 * @property {PreviewPerson | null} target
	 * @property {boolean} loading
	 * @property {string} error
	 */
	/**
	 * @typedef {object} MergeOutcome
	 * @property {string} targetId
	 * @property {string[]} sourceIds
	 * @property {number} completed Sources merged before stopping.
	 * @property {string} error Empty when every source merged.
	 */
	/** @type {{onmerged?: (outcome: MergeOutcome) => unknown, onclosed?: () => unknown}} */
	let { onmerged, onclosed } = $props();

	const FACE_PREVIEW_LIMIT = 12;
	/** @type {HTMLDialogElement} */
	let dialog;
	/** @type {MergePlan | null} */
	let plan = $state(null);
	let submitting = $state(false);
	let revision = 0;

	/**
	 * @param {string | string[]} sourceIds
	 * @param {string} targetId
	 */
	export async function open(sourceIds, targetId) {
		const current = ++revision;
		const ids = Array.isArray(sourceIds) ? [...sourceIds] : [sourceIds];
		plan = { sourceIds: ids, targetId, sources: [], target: null, loading: true, error: '' };
		submitting = false;
		if (!dialog.open) dialog.showModal();
		try {
			/** @type {PreviewPerson[]} */
			const [target, ...sources] = await Promise.all(
				[targetId, ...ids].map((id) => requestJson(`/api/media/persons/${encodeURIComponent(id)}?limit=1`))
			);
			// `plan` is only reset to null by closed(), which also bumps `revision`.
			if (current === revision) plan = { .../** @type {MergePlan} */ (plan), sources, target, loading: false };
		} catch (error) {
			if (current === revision) plan = { .../** @type {MergePlan} */ (plan), loading: false, error: /** @type {Error} */ (error).message || 'Could not load the merge preview.' };
		}
	}

	// The browser sends `close` a moment after the dialog is gone. Clean up right
	// away instead, or it would undo whatever the user does in that moment.
	function close() {
		dialog?.close();
		closed();
	}

	async function confirm() {
		if (!plan?.target || !plan.sources.length || submitting) return;
		submitting = true;
		// Bind completion to the plan being confirmed: `plan` may be cleared or
		// replaced by another preview before the PATCHes return.
		const { sourceIds, targetId } = plan;
		const current = revision;
		let completed = 0, error = '';
		try {
			for (const id of sourceIds) {
				await requestJson(`/api/media/persons/${encodeURIComponent(id)}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ mergeInto: targetId })
				});
				completed++;
			}
		} catch (err) {
			error = /** @type {Error} */ (err).message || 'Could not merge people.';
		}
		if (!completed) {
			// Nothing changed, so keep the preview open to retry or cancel.
			if (current !== revision) return;
			plan = { .../** @type {MergePlan} */ (plan), error: sourceIds.length > 1 ? `0 of ${sourceIds.length} completed. ${error}` : error };
			submitting = false;
			return;
		}
		if (current === revision) close();
		await onmerged?.({ targetId, sourceIds, completed, error });
	}

	function closed() {
		// Already cleaned up by close(), or open again with another preview.
		if (!plan || dialog?.open) return;
		revision++;
		plan = null;
		submitting = false;
		onclosed?.();
	}

	const label = (/** @type {PreviewPerson} */ person) => person.name || person.id;
</script>

<dialog class="merge-preview" aria-labelledby="merge-preview-title" bind:this={dialog} oncancel={(event) => { event.preventDefault(); if (!submitting) close(); }} onclose={closed}>
	<h2 id="merge-preview-title">Preview person merge</h2>
	{#if plan?.loading}
		<p role="status">Loading faces and merge impact…</p>
	{:else if plan?.target && plan.sources.length}
		{@const target = plan.target}
		{@const sourceFaces = plan.sources.reduce((sum, person) => sum + (person.faces?.length || 0), 0)}
		<div class="merge-preview-people">
			{#each [{ title: 'Keep', person: target }, ...plan.sources.map((person) => ({ title: 'Merge into target', person }))] as item, index (`${index}-${item.person.id}`)}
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
		{#if plan.sources.length === 1}<MatchEvidence personA={target} personB={plan.sources[0]} />{/if}
		<p>
			{plan.sources.length} source {plan.sources.length === 1 ? 'person' : 'people'} will be removed. {label(target)} will keep its name and identity, receive their faces ({(target.faces?.length || 0) + sourceFaces} total), and combine media links without deleting files. Favorites carry over; the cover may change unless pinned. This cannot be undone.
		</p>
	{/if}
	{#if plan?.error}<p class="auth-error" role="alert">{plan.error}</p>{/if}
	<div class="merge-preview-actions">
		<button type="button" class="secondary-action" onclick={close} disabled={submitting}>Cancel</button>
		<button type="button" onclick={confirm} disabled={submitting || !plan?.target || !plan?.sources.length}>
			{submitting ? 'Merging…' : 'Confirm merge'}
		</button>
	</div>
</dialog>
