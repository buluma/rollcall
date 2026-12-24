<script>
	// "Seen on screen" on the Search page: sites, @handles and apps that OCR
	// read in several files, as tiles that filter the results. The most common
	// few show at first, so the results stay near the top of the page.

	/** @typedef {import('#lib/rollcall-api.js').ScreenLabel} ScreenLabel */
	/** @type {{labels: ScreenLabel[], active: string | null, onpick: (label: string) => void, onresize: () => void}} */
	let { labels, active, onpick, onresize } = $props();

	const COLLAPSED_COUNT = 6;
	const KINDS = /** @type {const} */ ([
		{ kind: 'site', title: 'Sites' },
		{ kind: 'handle', title: 'Handles' },
		{ kind: 'app', title: 'Apps' }
	]);
	let expanded = $state(false);
	const groups = $derived(
		expanded
			? KINDS.map(({ kind, title }) => ({ title, labels: labels.filter((item) => item.kind === kind) })).filter((group) => group.labels.length)
			: [{ title: '', labels: labels.slice(0, COLLAPSED_COUNT) }]
	);

	/** @param {string} url */
	const thumbUrl = (url) => url.replace(/^\/media-files\//, '/api/media/thumb/');

	function toggle() {
		expanded = !expanded;
		onresize();
	}
</script>

{#if labels.length}
	<section id="screen-labels" class="screen-labels" aria-labelledby="screen-labels-heading">
		<div class="screen-labels-head">
			<h2 id="screen-labels-heading">Seen on screen</h2>
			{#if labels.length > COLLAPSED_COUNT}<button type="button" class="select-toggle" aria-expanded={expanded} onclick={toggle}>{expanded ? 'Show fewer' : `Show all ${labels.length}`}</button>{/if}
		</div>
		{#each groups as group (group.title)}
			{#if group.title}<h3>{group.title}</h3>{/if}
			<div class="screen-label-grid">
				{#each group.labels as item (item.label)}
					<button type="button" class="screen-label" class:active={active === item.label} aria-pressed={active === item.label} aria-label={`${item.label}, ${item.count} files`} title={item.label} onclick={() => onpick(item.label)}>
						<span class="screen-label-covers">{#each item.covers as url (url)}<img src={thumbUrl(url)} alt="" loading="lazy" />{/each}</span>
						<span class="screen-label-text"><span class="screen-label-name">{item.label}</span><span class="screen-label-count">{item.count}</span></span>
					</button>
				{/each}
			</div>
		{/each}
	</section>
{/if}

<style>
	.screen-labels { margin: 0 0 18px; }
	.screen-labels-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
	h2 { margin: 0; font-size: 14px; }
	h3 { margin: 14px 0 6px; color: var(--muted); font-size: 11px; }
	.screen-label-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
	.screen-label {
		min-width: 0;
		padding: 0;
		overflow: hidden;
		border: 1px solid var(--border);
		border-radius: var(--card-radius);
		background: var(--card-bg);
		color: var(--text);
		text-align: left;
		cursor: pointer;
	}
	.screen-label:hover,
	.screen-label.active { border-color: var(--accent); }
	.screen-label.active { background: color-mix(in srgb, var(--accent) 15%, transparent); }
	.screen-label-covers { display: grid; grid-template-columns: repeat(3, 1fr); gap: 2px; height: 84px; background: var(--border); }
	.screen-label-covers img { display: block; width: 100%; height: 84px; object-fit: cover; }
	.screen-label-text { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 8px 10px; font-size: 12px; }
	.screen-label-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.screen-label-count { color: var(--muted); }
</style>
