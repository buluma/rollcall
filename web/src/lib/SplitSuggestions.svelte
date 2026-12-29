<script>
	// Groups of one person's faces that may be someone else. Nothing moves
	// until someone picks what to do with a group and confirms it.
	import PersonPicker from '#lib/PersonPicker.svelte';
	import { exactPerson, personLabel } from '#lib/person-picker.js';
	import { requestJson } from '#lib/rollcall-api.js';
	/** @typedef {import('#lib/person-picker.js').PickerPerson} PickerPerson */
	/** @typedef {{id: string, cropUrl: string}} LookFace */
	/** @typedef {{distance: number, spread: number, maybeSame: boolean, files: number, manual: number, faces: LookFace[]}} Look */
	/** @typedef {{faces: number, kept: string[], main: {count: number, examples: LookFace[]}, looks: Look[]}} Suggestions */
	/** @type {{person: {id: string, name?: string, faces?: {id: string}[]}, people: PickerPerson[], onmoved: () => void}} */
	let { person, people, onmoved } = $props();

	/** @type {Suggestions | null} */
	let result = $state.raw(null);
	let error = $state('');
	let busy = $state(false);
	/** @type {{count: number, person: {id: string, name: string, slug?: string}} | null} */
	let moved = $state.raw(null);
	// Faces taken out of their group before moving it.
	/** @type {string[]} */
	let skipped = $state([]);
	// Who each group is, by its first face: the text, and the person picked from the list.
	/** @type {Record<string, string>} */
	let names = $state({});
	/** @type {Record<string, PickerPerson>} */
	let picked = $state({});
	let requestId = 0;

	const path = $derived(`/api/media/persons/${encodeURIComponent(person.id)}`);
	const personName = $derived(person.name || person.id);
	// Later pages of files replace the person too; only other faces matter here.
	const version = $derived(`${person.id} ${(person.faces || []).map(({ id }) => id).join()}`);
	const faceCount = (/** @type {number} */ count) => `${count} face${count === 1 ? '' : 's'}`;

	async function load() {
		const id = ++requestId;
		error = '';
		try {
			const data = /** @type {Suggestions} */ (await requestJson(`${path}/split-suggestions`));
			if (id !== requestId) return;
			result = data;
			skipped = [];
		} catch (err) {
			if (id !== requestId) return;
			// Never leave faces showing that may be locked by now.
			result = null;
			error = `Could not look for other people: ${/** @type {Error} */ (err).message}`;
		}
	}
	$effect(() => {
		void version;
		void load();
		return () => { requestId++; };
	});

	const chosen = (/** @type {Look} */ look) => look.faces.filter(({ id }) => !skipped.includes(id)).map(({ id }) => id);
	/** @param {Look} look @returns {{id?: string, name: string}} */
	function targetOf(look) {
		const key = look.faces[0].id, name = (names[key] || '').trim();
		const known = picked[key] && personLabel(picked[key]) === name ? picked[key] : exactPerson(people, name);
		return known ? { id: known.id, name: known.name || known.id } : { name };
	}
	/** @param {string} action @param {object} body */
	const post = (action, body) => requestJson(`${path}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

	/** @param {Look} look */
	async function move(look) {
		const faceIds = chosen(look), target = targetOf(look);
		const to = target.id ? `${target.name}, who is already in Rollcall` : target.name ? `a new person called ${target.name}` : 'a new unnamed person';
		if (!window.confirm(`Move ${faceCount(faceIds.length)} from ${personName} to ${to}? They stay there on later scans.`)) return;
		busy = true; error = ''; moved = null;
		try {
			const outcome = /** @type {{person: {id: string, name: string, slug?: string}, moved: number}} */ (await post('split', { faceIds, ...(target.id ? { personId: target.id } : { name: target.name }) }));
			moved = { count: outcome.moved, person: outcome.person };
			onmoved();
		} catch (err) { error = `Could not move the faces: ${/** @type {Error} */ (err).message}`; }
		finally { busy = false; }
	}
	/** @param {string[]} faceIds @param {boolean} keep */
	async function setKept(faceIds, keep) {
		busy = true; error = ''; moved = null;
		try { await post('keep-faces', { faceIds, keep }); await load(); }
		catch (err) { error = `Could not save that: ${/** @type {Error} */ (err).message}`; }
		finally { busy = false; }
	}
	/** @param {string} id */
	const toggle = (id) => { skipped = skipped.includes(id) ? skipped.filter((item) => item !== id) : [...skipped, id]; };
</script>

{#if error}<p role="alert">{error}</p>{/if}
{#if moved}<p role="status">Moved {faceCount(moved.count)} to <a href={`/person/${encodeURIComponent(moved.person.slug || moved.person.id)}`}>{moved.person.name}</a>.</p>{/if}
{#if result && (result.looks.length || result.kept.length)}
	<section class="split-suggestions" aria-label="Possible other people">
		<h2>Possible other people</h2>
		{#if result.looks.length}
			<div class="split-main">
				{#each result.main.examples as face (face.id)}<img src={face.cropUrl} alt={`Face in the largest group of ${personName}`} loading="lazy" />{/each}
				<p>{personName}'s largest group has {result.main.count} of {result.faces} faces and looks like this. The groups below look different. A distance of 0 means identical, and different accounts are usually at least 1.1 apart.</p>
			</div>
		{/if}
		{#each result.looks as look (look.faces[0].id)}
			{@const key = look.faces[0].id}
			{@const count = chosen(look).length}
			{@const target = targetOf(look)}
			<article aria-label={`Group of ${faceCount(look.faces.length)}`}>
				<h3>{faceCount(look.faces.length)} in {look.files} file{look.files === 1 ? '' : 's'} · {look.maybeSame ? 'may be the same person at another angle' : 'looks like someone else'}</h3>
				<p>{look.distance.toFixed(2)} from the largest group, {look.spread.toFixed(2)} on average within this one.{look.manual ? ` ${look.manual === look.faces.length ? 'All of these were' : look.manual === 1 ? '1 of these was' : `${look.manual} of these were`} moved or merged here by hand.` : ''} Click a face to leave it out.</p>
				<div class="split-faces">
					{#each look.faces as face (face.id)}
						<button type="button" aria-pressed={!skipped.includes(face.id)} aria-label="Include this face" disabled={busy} onclick={() => toggle(face.id)}><img src={face.cropUrl} alt="" loading="lazy" /></button>
					{/each}
				</div>
				<div class="split-actions">
					<PersonPicker {people} allowNew label="Who is in this group" placeholder="Name, or leave empty" disabled={busy} bind:value={names[key]} onpick={(choice) => (picked[key] = choice)} />
					<button type="button" disabled={busy || !count} onclick={() => move(look)}>Move {faceCount(count)} to {target.id ? target.name : target.name ? `new person ${target.name}` : 'a new person'}</button>
					<button type="button" class="secondary" disabled={busy || !count} onclick={() => setKept(chosen(look), true)}>{count === look.faces.length ? 'They' : `These ${count}`} belong here</button>
				</div>
			</article>
		{/each}
		{#if result.kept.length}
			<p class="split-kept">You confirmed that {faceCount(result.kept.length)} that may look different belong{result.kept.length === 1 ? 's' : ''} here. <button type="button" class="secondary" disabled={busy} onclick={() => setKept(result?.kept || [], false)}>Check them again</button></p>
		{/if}
	</section>
{/if}

<style>
	.split-suggestions { margin:0 0 24px; }
	h2 { margin:0 0 10px; font-size:16px; }
	h3 { margin:0 0 4px; font-size:13px; }
	p { margin:0 0 10px; color:var(--muted); font-size:12px; }
	.split-main { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
	.split-main p { flex:1 1 300px; margin:0 0 0 8px; }
	article { padding:14px 0; border-bottom:1px solid var(--border); }
	img { display:block; width:64px; height:64px; border-radius:8px; object-fit:cover; background:var(--bg); }
	.split-faces { display:flex; flex-wrap:wrap; gap:6px; max-height:220px; overflow-y:auto; }
	.split-faces button { width:68px; height:68px; padding:0; border:2px solid var(--accent); border-radius:10px; background:none; }
	.split-faces button[aria-pressed='false'] { border-color:var(--border); }
	.split-faces button[aria-pressed='false'] img { opacity:.3; }
	.split-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:10px; }
	.split-kept { margin-top:14px; }
</style>
