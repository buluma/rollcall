<script>
	// The active filters of a browse page as removable pills, plus "Clear
	// all" (RC-82). Shown above the results whether or not the page's filter
	// panel is open, so a filtered view always says so. The page owns the
	// filters; `onRemove(key)` clears one and `onClear()` clears them all.
	/**
	 * @type {{
	 *   pills: {key: string, label: string}[],
	 *   onRemove: (key: string) => unknown,
	 *   onClear: () => unknown,
	 *   id?: string,
	 *   clearId?: string,
	 * }}
	 */
	let { pills, onRemove, onClear, id = undefined, clearId = undefined } = $props();
</script>

{#if pills.length}
	<div class="active-filters" {id} role="group" aria-label="Active filters">
		{#each pills as pill (pill.key)}
			<button type="button" class="active-filter-pill" aria-label={`Remove filter: ${pill.label}`} onclick={() => onRemove(pill.key)}>
				<span>{pill.label}</span><span aria-hidden="true">×</span>
			</button>
		{/each}
		<button type="button" class="active-filters-clear" id={clearId} onclick={onClear}>Clear all</button>
	</div>
{/if}
