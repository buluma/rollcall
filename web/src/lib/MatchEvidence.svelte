<script module>
	// One comparison at a time across the page: each reads two people's faces
	// on the server, and Review shows up to 15 of them.
	/** @type {Promise<unknown>} */
	let queue = Promise.resolve();
</script>

<script>
	import { requestJson } from '#lib/rollcall-api.js';

	// Sample faces that speak for and against two people being the same person.
	/** @typedef {{id: string, name?: string, faceCount?: number}} EvidencePerson */
	/** @typedef {{id: string, cropUrl: string}} EvidenceFace */
	/** @typedef {{matching: number, compared: number, unlike: EvidenceFace[]}} EvidenceSide */
	/** @typedef {{alike: {a: EvidenceFace, b: EvidenceFace}[], a: EvidenceSide, b: EvidenceSide}} Evidence */
	/** @type {{personA: EvidencePerson, personB: EvidencePerson}} */
	let { personA, personB } = $props();

	/** @type {Evidence | null} */
	let evidence = $state.raw(null);
	let failed = $state(false);
	const path = $derived(`/api/media/persons/${encodeURIComponent(personA.id)}/compare/${encodeURIComponent(personB.id)}`);
	// Compare again when a merge gave one of them more faces.
	const version = $derived(`${path} ${personA.faceCount} ${personB.faceCount}`);

	$effect(() => {
		void version;
		const url = path;
		let current = true;
		evidence = null;
		failed = false;
		queue = queue.then(async () => {
			if (!current) return;
			try {
				const result = /** @type {Evidence} */ (await requestJson(url));
				if (current) evidence = result;
			} catch {
				if (current) failed = true;
			}
		});
		return () => { current = false; };
	});

	const label = (/** @type {EvidencePerson} */ person) => person.name || person.id;
	/** @param {EvidencePerson} person @param {EvidenceSide} side */
	function summary(person, { matching, compared }) {
		if (!compared) return `No faces of ${label(person)} to compare`;
		if (matching === compared) return compared === 1 ? `The one compared face of ${label(person)} has a match` : `All ${compared} compared faces of ${label(person)} have a match`;
		return `${compared - matching} of ${compared} compared faces of ${label(person)} ${compared - matching === 1 ? 'has' : 'have'} no match`;
	}
</script>

<div class="match-evidence">
	{#if failed}
		<p>Could not compare their faces.</p>
	{:else if !evidence}
		<p>Comparing faces…</p>
	{:else}
		<div>
			<p>{evidence.alike.length ? 'Most alike' : 'No faces look alike'}</p>
			{#each evidence.alike as pair (`${pair.a.id}:${pair.b.id}`)}
				<span class="match-evidence-pair"><img src={pair.a.cropUrl} alt={`Face of ${label(personA)}`} loading="lazy" /><img src={pair.b.cropUrl} alt={`Similar face of ${label(personB)}`} loading="lazy" /></span>
			{/each}
		</div>
		{#each [{ person: personA, side: evidence.a }, { person: personB, side: evidence.b }] as { person, side } (person.id)}
			<div>
				<p>{summary(person, side)}</p>
				{#each side.unlike as face (face.id)}<img src={face.cropUrl} alt={`Face of ${label(person)} without a match`} loading="lazy" />{/each}
			</div>
		{/each}
	{/if}
</div>
