<script>
	import { activePreset, orderedSizes, SIZE_PRESETS } from '#lib/search-filters.js';

	// One-click file sizes and a smallest and largest size in MB, for every
	// page that filters by size.
	/** @typedef {import('#lib/search-filters.js').SizeRange} SizeRange */
	/** @type {{range: SizeRange, onchange: (range: SizeRange) => void}} */
	let { range, onchange } = $props();
	const active = $derived(activePreset(SIZE_PRESETS, range));

	/** @param {string} raw */
	const megabytes = (raw) => (raw.trim() && Number(raw) >= 0 ? Number(raw) : null);

	/** @param {'minMb' | 'maxMb'} key @param {Event & {currentTarget: HTMLInputElement}} event */
	function setSize(key, event) {
		onchange(orderedSizes({ minMb: range.minMb, maxMb: range.maxMb, [key]: megabytes(event.currentTarget.value) }));
	}
</script>

<div class="tag-list-bar" role="group" aria-label="File size">
	<span class="filter-group-label" aria-hidden="true">Size</span>
	{#each SIZE_PRESETS as item (item.label)}<button class="tag-chip" class:active={active === item} type="button" aria-pressed={active === item} onclick={() => onchange({ minMb: item.minMb, maxMb: item.maxMb })}>{item.label}</button>{/each}
	<span class="search-range">
		<input type="number" min="0" step="any" inputmode="decimal" placeholder="Min" aria-label="Smallest size in MB" value={range.minMb ?? ''} onchange={(event) => setSize('minMb', event)} />
		–
		<input type="number" min="0" step="any" inputmode="decimal" placeholder="Max" aria-label="Largest size in MB" value={range.maxMb ?? ''} onchange={(event) => setSize('maxMb', event)} />
		MB
	</span>
</div>

<style>
	.search-range { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-size:11px; }
	.search-range input { box-sizing:border-box; width:76px; min-height:28px; padding:3px 8px; font-size:11px; }
</style>
