<script>
	// Who else has a face in this person's photos and videos, with those files.
	// Says nothing about how they know each other.
	import { onMount } from 'svelte';
	import { openViewer } from '#lib/media-viewer.svelte.js';
	import { requestJson } from '#lib/rollcall-api.js';
	/** @typedef {{id: string, name?: string, slug?: string | null, faceUrl?: string | null, count: number, files: import('#lib/rollcall-api.js').MediaFile[]}} OtherPerson */
	/** @type {{person: {id: string, name?: string, faces?: {id: string}[]}}} */
	let { person } = $props();

	const SHOWN = 8;
	/** @type {OtherPerson[]} */
	let people = $state.raw([]);
	let total = $state(0), expanded = $state(false);
	const label = (/** @type {OtherPerson} */ other) => other.name || other.id;
	// Later pages of files replace the person too; only other faces matter here.
	const version = $derived(`${person.id} ${(person.faces || []).map(({ id }) => id).join()}`);

	// The same faces can have fewer files and people once the Vault is locked.
	let locks = $state(0);
	onMount(() => {
		const locked = () => { locks++; };
		window.addEventListener('rollcall-vault-locked', locked);
		return () => window.removeEventListener('rollcall-vault-locked', locked);
	});

	$effect(() => {
		void locks;
		const id = version.split(' ')[0];
		let current = true;
		// Cleared first: after locking the Vault, none of the old ones may stay.
		people = [];
		requestJson(`/api/media/persons/${encodeURIComponent(id)}/seen-with`).then(
			(/** @type {{people: OtherPerson[], total: number}} */ result) => {
				if (current) ({ people, total } = result);
			},
			// An extra on this page, so without it there is just no list.
			() => {}
		);
		return () => { current = false; };
	});
</script>

{#if people.length}
	<section class="seen-together" aria-label="In the same photos and videos">
		<h2>In the same photos and videos</h2>
		<ul>
			{#each expanded ? people : people.slice(0, SHOWN) as other (other.id)}
				<li>
					<a href={`/person/${encodeURIComponent(other.slug || other.id)}`}>{#if other.faceUrl}<img src={other.faceUrl} alt="" loading="lazy" />{/if}{label(other)}</a>
					<button type="button" class="secondary" aria-label={`Show ${other.count} file${other.count === 1 ? '' : 's'} with ${label(other)}`} onclick={() => openViewer(other.files)}>{other.count} file{other.count === 1 ? '' : 's'}</button>
				</li>
			{/each}
		</ul>
		{#if people.length > SHOWN}<button type="button" class="tag-list-toggle" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>{expanded ? 'Show fewer' : `Show ${people.length < total ? `the first ${people.length} of ${total}` : `all ${total}`}`}</button>{/if}
	</section>
{/if}

<style>
	.seen-together { margin:0 0 16px; }
	h2 { margin:0 0 8px; color:var(--muted); font-size:12px; font-weight:600; }
	ul { display:flex; flex-wrap:wrap; gap:8px; margin:0 0 8px; padding:0; list-style:none; }
	li { display:flex; align-items:center; gap:8px; padding:4px 6px 4px 4px; border:1px solid var(--border); border-radius:999px; background:var(--card-bg); font-size:12px; }
	a { display:flex; align-items:center; gap:8px; padding-left:4px; color:var(--text); overflow-wrap:anywhere; }
	img { width:28px; height:28px; border-radius:999px; object-fit:cover; background:var(--bg); }
	li button { padding:4px 10px; border-radius:999px; }
</style>
