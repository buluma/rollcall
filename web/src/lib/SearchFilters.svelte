<script>
	import LengthFilter from '#lib/LengthFilter.svelte';
	import SizeFilter from '#lib/SizeFilter.svelte';

	// The Search page's own filters (RC-122): where to look, likely outdoors
	// (RC-181), and ranges of file size, video length and post date. The filters it shares with the Library stay in MediaBrowser.

	/** @typedef {import('#lib/search-filters.js').SearchRanges & {vault: string, place: string | null}} SearchValues */
	/** @type {{filters: SearchValues, onchange: (patch: Partial<SearchValues> & {date?: string}) => void}} */
	let { filters, onchange } = $props();

	const PLACES = [
		{ value: '', label: 'Everywhere' },
		{ value: 'unvaulted', label: 'Library' },
		{ value: 'vaulted', label: 'Vault' }
	];

	/** @param {'from' | 'to'} key @param {Event & {currentTarget: HTMLInputElement}} event */
	function setDay(key, event) {
		const next = { from: filters.from, to: filters.to, [key]: event.currentTarget.value };
		const swap = next.from && next.to && next.from > next.to;
		// Own dates replace a preset such as "Last 7 days".
		onchange({ date: '', ...(swap ? { from: next.to, to: next.from } : next) });
	}
</script>

<div class="tag-list-bar" role="group" aria-label="Where to search">
	<span class="filter-group-label" aria-hidden="true">In</span>
	{#each PLACES as place (place.value)}<button class="tag-chip" class:active={filters.vault === place.value} type="button" aria-pressed={filters.vault === place.value} onclick={() => onchange({ vault: place.value })}>{place.label}</button>{/each}
</div>
<div class="tag-list-bar" role="group" aria-label="Place">
	<span class="filter-group-label" aria-hidden="true">Place</span>
	<button class="tag-chip" class:active={!filters.place} type="button" aria-pressed={!filters.place} onclick={() => onchange({ place: null })}>Anywhere</button>
	<button class="tag-chip" class:active={filters.place === 'outdoors'} type="button" aria-pressed={filters.place === 'outdoors'} onclick={() => onchange({ place: 'outdoors' })}>Likely outdoors</button>
</div>
<SizeFilter range={filters} {onchange} />
<LengthFilter range={filters} {onchange} />
<div class="tag-list-bar" role="group" aria-label="Post date">
	<span class="filter-group-label" aria-hidden="true">Dates</span>
	<span class="search-range">
		<input type="date" aria-label="From date" value={filters.from} onchange={(event) => setDay('from', event)} />
		–
		<input type="date" aria-label="Until date" value={filters.to} onchange={(event) => setDay('to', event)} />
	</span>
</div>

<style>
	.search-range {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--muted);
		font-size: 11px;
	}
	.search-range input {
		box-sizing: border-box;
		min-height: 28px;
		padding: 3px 8px;
		font-size: 11px;
	}
</style>
