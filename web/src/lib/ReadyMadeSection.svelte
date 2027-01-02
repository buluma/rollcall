<script>
	import { onMount } from 'svelte';
	import { countFiles, coverUrl } from '#lib/file-albums.js';
	import { albumHref, loadFrequentPeople, loadReadyMade, personHref } from '#lib/ready-made.js';

	// The Albums page's collections that fill themselves (RC-199), and the people
	// in the most files. Clear covers and names immediately when the Vault locks.

	/** @type {{search?: string}} */
	let { search = '' } = $props();
	let collections = $state(/** @type {Awaited<ReturnType<typeof loadReadyMade>>} */ ([]));
	let people = $state(/** @type {import('#lib/ready-made.js').FrequentPerson[]} */ ([]));
	let error = $state('');
	let revision = 0;
	const personName = (/** @type {import('#lib/ready-made.js').FrequentPerson} */ person) => person.name || person.id;
	const matches = (/** @type {string} */ name) => name.toLowerCase().includes(search.trim().toLowerCase());
	let shownCollections = $derived(collections.filter(({ name }) => matches(name)));
	let shownPeople = $derived(people.filter((person) => matches(personName(person))));

	async function load() {
		const current = ++revision;
		try {
			const [loaded, frequent] = await Promise.all([loadReadyMade(), loadFrequentPeople()]);
			if (current !== revision) return;
			collections = loaded;
			people = frequent.people;
			error = '';
		} catch (err) {
			if (current === revision) error = /** @type {Error} */ (err).message;
		}
	}

	onMount(() => {
		const reload = () => void load();
		reload();
		const locked = () => {
			collections = [];
			people = [];
			reload();
		};
		window.addEventListener('rollcall-vault-locked', locked);
		window.addEventListener('rollcall-media-changed', reload);
		return () => {
			revision++;
			window.removeEventListener('rollcall-vault-locked', locked);
			window.removeEventListener('rollcall-media-changed', reload);
		};
	});
</script>

{#if error}
	<p class="empty-state" role="alert">Could not load the ready-made collections: {error}</p>
{:else}
	{#if shownCollections.length}
		<section class="album-section" aria-labelledby="ready-made-heading">
			<h2 id="ready-made-heading">Ready-made collections</h2>
			<p class="album-section-intro">Includes Vault files while unlocked.</p>
			<div class="albums-grid" id="ready-made-grid">
				{#each shownCollections as { id, name, about, filters, count, cover } (id)}
					<a class="album-card moment-album-card" href={albumHref(filters)}>
						{#if cover}<img class="album-cover" src={coverUrl(cover)} alt="" loading="lazy" />{/if}
						<h3>{name}</h3>
						<p>{about}</p>
						<p class="smart-album-count">{countFiles(count)}</p>
					</a>
				{/each}
			</div>
		</section>
	{/if}
	{#if shownPeople.length}
		<section class="album-section" aria-labelledby="frequent-people-heading">
			<h2 id="frequent-people-heading">Frequently appearing people</h2>
			<p class="album-section-intro">People in the most visible files.</p>
			<ul class="frequent-people">
				{#each shownPeople as person (person.id)}
					<li>
						<a href={personHref(person.id)}>
							{#if person.faceUrl}<img src={person.faceUrl} alt="" loading="lazy" />{/if}
							<span>{personName(person)}</span>
							<small>{countFiles(person.count)}</small>
						</a>
					</li>
				{/each}
			</ul>
		</section>
	{/if}
{/if}

<style>
	.frequent-people { display:flex; flex-wrap:wrap; gap:8px; margin:0; padding:0; list-style:none; }
	li { min-width:0; max-width:100%; }
	a:not(.album-card) { display:flex; align-items:center; gap:8px; padding:4px 12px 4px 4px; border:1px solid var(--border); border-radius:999px; background:var(--card-bg); color:var(--text); font-size:13px; text-decoration:none; }
	a:not(.album-card):hover, a:not(.album-card):focus-visible { border-color:var(--muted); }
	li img { width:32px; height:32px; border-radius:999px; object-fit:cover; background:var(--bg); }
	li span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	li span:first-child { padding-left:8px; }
	small { flex:none; color:var(--muted); }
</style>
