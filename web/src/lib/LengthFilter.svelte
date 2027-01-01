<script>
	import { formatTimestamp } from '#lib/media-format.js';
	import { activePreset, LENGTH_PRESETS, parseLength } from '#lib/search-filters.js';

	// One-click video lengths and a shortest and longest length, for every page
	// that filters by length.
	/** @typedef {import('#lib/search-filters.js').LengthRange} LengthRange */
	/** @type {{range: LengthRange, onchange: (range: LengthRange) => void}} */
	let { range, onchange } = $props();
	const active = $derived(activePreset(LENGTH_PRESETS, range));

	// A range typed the wrong way round is turned the right way, as it could
	// never match anything.
	/** @param {'minSec' | 'maxSec'} key @param {Event & {currentTarget: HTMLInputElement}} event */
	function setLength(key, event) {
		const seconds = parseLength(event.currentTarget.value);
		// Shows how the text was read: "2" becomes 2:00, anything else clears.
		event.currentTarget.value = formatTimestamp(seconds) ?? '';
		const next = { minSec: range.minSec, maxSec: range.maxSec, [key]: seconds };
		const swap = next.minSec !== null && next.maxSec !== null && next.minSec > next.maxSec;
		onchange(swap ? { minSec: next.maxSec, maxSec: next.minSec } : next);
	}
</script>

<div class="tag-list-bar" role="group" aria-label="Video length">
	<span class="filter-group-label" aria-hidden="true">Length</span>
	{#each LENGTH_PRESETS as item (item.label)}<button class="tag-chip" class:active={active === item} type="button" aria-pressed={active === item} onclick={() => onchange({ minSec: item.minSec, maxSec: item.maxSec })}>{item.label}</button>{/each}
	<span class="search-range">
		<input class="search-length" type="text" placeholder="Min" aria-label="Shortest length, as minutes:seconds" value={formatTimestamp(range.minSec) ?? ''} onchange={(event) => setLength('minSec', event)} />
		–
		<input class="search-length" type="text" placeholder="Max" aria-label="Longest length, as minutes:seconds" value={formatTimestamp(range.maxSec) ?? ''} onchange={(event) => setLength('maxSec', event)} />
		m:ss
	</span>
</div>

<style>
	.search-range { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-size:11px; }
	.search-range input { box-sizing:border-box; width:76px; min-height:28px; padding:3px 8px; font-size:11px; }
</style>
