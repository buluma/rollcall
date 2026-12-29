<script>
	// One person whose faces do not all look alike, and what makes them doubtful.
	/** @typedef {{id: string, cropUrl: string}} GroupFace */
	/** @typedef {{person: {id: string, name?: string, slug?: string | null, faceUrl?: string | null, qualityReviewedAt?: number | null}, faces: number, compared: number, outside: number, unclear: number, main: {count: number, examples: GroupFace[]}, others: {count: number, example: GroupFace}[]}} MixedGroupResult */
	/** @type {{group: MixedGroupResult, busy: boolean, onmark: () => void}} */
	let { group, busy, onmark } = $props();

	const name = $derived(group.person.name || group.person.id);
	const href = $derived(`/person/${encodeURIComponent(group.person.slug || group.person.id)}`);
	const notShown = $derived(group.outside - group.others.reduce((sum, { count }) => sum + count, 0));
	const facesText = (/** @type {number} */ count) => `${count} face${count === 1 ? '' : 's'}`;
	const reasons = $derived([
		group.main.count === 1
			? `None of the ${group.compared} compared faces look alike.`
			: `${group.outside} of ${group.compared} compared faces do not look like the largest group.`,
		group.unclear && (group.unclear === group.outside ? 'All of the others are unclear pictures: small, turned away or barely detected.' : `${group.unclear} of the others ${group.unclear === 1 ? 'is an unclear picture' : 'are unclear pictures'}: small, turned away or barely detected.`),
		group.compared < 5 && 'There are few faces to go by.',
		group.compared < group.faces && `Only the clearest ${group.compared} of ${group.faces} faces were compared.`
	].filter(Boolean));
</script>

<article class="mixed-group" aria-label={name}>
	<div class="mixed-group-head">
		{#if group.person.faceUrl}<img src={group.person.faceUrl} alt="" loading="lazy" />{/if}
		<div class="mixed-group-why"><a {href}>{name}</a><p>{reasons.join(' ')}</p></div>
		<a class="mixed-group-review" href={`${href}#person-face-review`} aria-label={`Review faces of ${name}`}>Review faces</a>
		<button class="secondary" type="button" disabled={busy} onclick={onmark}>{group.person.qualityReviewedAt ? 'Mark unreviewed' : 'Mark reviewed'}</button>
	</div>
	<div class="mixed-group-looks">
		{#if group.main.count > 1}
			<div>
				<p>Largest group · {facesText(group.main.count)}</p>
				{#each group.main.examples as face (face.id)}<img src={face.cropUrl} alt={`Face in the largest group of ${name}`} loading="lazy" />{/each}
			</div>
		{/if}
		<div>
			<p>{group.main.count > 1 ? 'Others' : 'Faces'}{notShown > 0 ? ` · ${notShown} more not shown` : ''}</p>
			{#each group.main.count > 1 ? group.others : [{ count: 1, example: group.main.examples[0] }, ...group.others] as { count, example } (example.id)}
				<figure><img src={example.cropUrl} alt={`Different face filed under ${name}`} loading="lazy" />{#if count > 1}<figcaption>{facesText(count)}</figcaption>{/if}</figure>
			{/each}
		</div>
	</div>
</article>

<style>
	.mixed-group { padding:14px 0; border-bottom:1px solid var(--border); }
	.mixed-group-head { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
	.mixed-group-head img { width:36px; height:36px; border-radius:999px; object-fit:cover; background:var(--bg); }
	.mixed-group-why { flex:1 1 300px; min-width:0; }
	.mixed-group-why a { color:var(--text); font-weight:600; overflow-wrap:anywhere; }
	.mixed-group-why p { margin:4px 0 0; color:var(--muted); font-size:12px; }
	.mixed-group-review { color:var(--text); font-size:12px; }
	.mixed-group-looks { display:flex; flex-wrap:wrap; gap:10px 28px; margin-top:10px; color:var(--muted); font-size:11px; }
	.mixed-group-looks p { margin:0 0 6px; }
	.mixed-group-looks img { width:64px; height:64px; margin-right:6px; border-radius:8px; object-fit:cover; background:var(--bg); }
	figure { display:inline-block; margin:0; vertical-align:top; }
	figcaption { text-align:center; }
</style>
