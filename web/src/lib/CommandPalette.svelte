<script>
	// @ts-nocheck
	import { onMount, tick } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { requestJson } from '#lib/rollcall-api.js';
	let palette, help, searchInput;
	let query = $state(''), active = $state(0), people = $state([]), tags = $state([]), loading = $state(false), lookupError = $state(false);
	let revision = 0, cache = null;
	const commands = [ ['People', '/'], ['Review', '/review'], ['Library', '/library'], ['Vault', '/vault'], ['Albums', '/albums'], ['Favorites', '/favorites'], ['Duplicates', '/duplicates'], ['Following', '/following'], ['Slideshow', '/overview'], ['Maintenance', '/maintenance'] ];
	let matches = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return [
			...commands.filter(([label]) => `go to ${label}`.toLowerCase().includes(q)).map(([label, href]) => ({ label: `Go to ${label}`, href, group: 'Go to' })),
			...(q ? people.filter((p) => p.name?.toLowerCase().includes(q)).slice(0, 8).map((p) => ({ label: p.name, href: `/person/${encodeURIComponent(p.id)}`, group: 'People', detail: 'Person' })) : []),
			...(q ? tags.filter((t) => t.tag?.toLowerCase().includes(q)).slice(0, 8).map((t) => ({ label: t.tag, href: `/library?tag=${encodeURIComponent(t.tag)}`, group: 'Tags', detail: `${t.count} file${t.count === 1 ? '' : 's'}` })) : [])
		];
	});
	function openPalette() { if (palette.open) return; if (document.querySelector('dialog[open]')) return; query = ''; active = 0; people = []; tags = []; cache = null; lookupError = false; palette.showModal(); void tick().then(() => searchInput?.focus()); }
	function closePalette() { revision++; palette.close(); }
	async function search(value) {
		query = value; active = 0; const current = ++revision;
		if (!value.trim()) { loading = false; return; }
		loading = true;
		if (!cache) cache = Promise.allSettled([requestJson('/api/media/persons-names'), requestJson('/api/media/tags')]);
		const [personResult, tagResult] = await cache;
		if (current !== revision || !palette.open) return;
		people = personResult.status === 'fulfilled' ? personResult.value.persons || [] : [];
		tags = tagResult.status === 'fulfilled' ? tagResult.value.tags || [] : [];
		lookupError = personResult.status === 'rejected' || tagResult.status === 'rejected';
		if (lookupError) cache = null;
		loading = false;
	}
	function select(item) { if (!item) return; closePalette(); void goto(item.href); }
	function inputKey(event) {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (matches.length) active = (active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length; }
		else if (event.key === 'Enter') { event.preventDefault(); select(matches[active]); }
	}
	function typing(target) { return target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)); }
	function keydown(event) {
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { if (document.querySelector('dialog[open]') && !palette.open) return; event.preventDefault(); if (palette.open) closePalette(); else openPalette(); return; }
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || typing(event.target) || document.querySelector('dialog[open]') || document.querySelector('.lightbox:not([hidden])')) return;
		if (event.key === '?') { event.preventDefault(); help.showModal(); }
		else if (event.key === '/') {
			// The person page has no search of its own; jump to People's.
			if (page.url.pathname.startsWith('/person/')) { event.preventDefault(); void goto('/?focus=search'); return; }
			const ids = page.url.pathname === '/' ? ['search'] : ['/library', '/vault'].includes(page.url.pathname) ? ['photo-search'] : page.url.pathname === '/albums' ? ['album-search'] : page.url.pathname === '/favorites' ? ['fav-person-filter'] : [];
			const input = ids.map((id) => document.getElementById(id)).find(Boolean); if (input) { event.preventDefault(); input.focus(); }
		}
	}
	onMount(() => { document.addEventListener('keydown', keydown); window.addEventListener('rollcall-open-palette', openPalette); return () => { revision++; document.removeEventListener('keydown', keydown); window.removeEventListener('rollcall-open-palette', openPalette); }; });
</script>
<dialog class="palette" bind:this={palette} aria-label="Command palette" onclose={() => { revision++; }} onclick={(event) => { if (event.target === palette) closePalette(); }}>
	<input bind:this={searchInput} class="command-palette-input" role="combobox" aria-label="Command palette search" aria-expanded="true" aria-controls="palette-results" aria-activedescendant={matches[active] ? `palette-item-${active}` : undefined} autocomplete="off" placeholder="Jump to a person, tag, or page…" value={query} oninput={(event) => search(event.currentTarget.value)} onkeydown={inputKey} />
	<div class="command-palette-results" id="palette-results" role="listbox" aria-label="Search results">
		{#each matches as item, index}
			{#if index === 0 || matches[index - 1].group !== item.group}<div class="command-palette-section" role="presentation">{item.group}</div>{/if}
			<button type="button" id={`palette-item-${index}`} role="option" aria-selected={index === active} class="command-palette-item" class:active={index === active} onmouseenter={() => { active = index; }} onclick={() => select(item)}><span>{item.label}</span>{#if item.detail}<span class="command-palette-sublabel">{item.detail}</span>{/if}</button>
		{/each}
		{#if !matches.length}<div class="command-palette-empty">{loading ? 'Searching…' : 'No matches.'}</div>{/if}
		{#if lookupError}<p class="lookup-error" role="status">People or tags couldn’t be loaded. Try typing again.</p>{/if}
	</div>
	<div class="palette-footer"><span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span><span><kbd>↵</kbd> Open</span><span><kbd>esc</kbd> Close</span></div>
</dialog>
<dialog class="help" bind:this={help} aria-labelledby="shortcuts-title" onclick={(event) => { if (event.target === help) help.close(); }}>
	<div class="help-heading"><h2 id="shortcuts-title">Keyboard shortcuts</h2><button type="button" class="dialog-close" aria-label="Close shortcuts" onclick={() => help.close()}>×</button></div>
	<section><h3>Anywhere</h3><p><kbd>Ctrl/⌘ K</kbd> Open command palette</p><p><kbd>/</kbd> Focus page search, when available</p><p><kbd>?</kbd> Show shortcuts</p></section>
	<section><h3>Command palette</h3><p><kbd>↑ / ↓</kbd> Move selection</p><p><kbd>Enter</kbd> Open selection</p><p><kbd>Esc</kbd> Close</p></section>
	<section><h3>Media viewer</h3><p><kbd>← / →</kbd> or <kbd>p / n</kbd> Previous / next</p><p><kbd>Space / k</kbd> Play / pause</p><p><kbd>f</kbd> Favorite <kbd>i</kbd> Details <kbd>d</kbd> Delete</p><p><kbd>Esc</kbd> Close</p></section>
	<section><h3>Person face review</h3><p><kbd>j / k</kbd> or <kbd>← / →</kbd> Move between faces</p><p><kbd>x</kbd> Select face <kbd>m</kbd> Move to person</p><p><kbd>Enter</kbd> Reject selected <kbd>Esc</kbd> Clear selection</p></section>
	<section><h3>Slideshow</h3><p><kbd>← / →</kbd> or <kbd>p / n</kbd> Previous / next</p><p><kbd>Space / k</kbd> Play / pause <kbd>m</kbd> Mute <kbd>s</kbd> Shuffle</p></section>
</dialog>
<style>
	dialog { color:var(--text); background:var(--card-bg); border:1px solid var(--border); border-radius:12px; box-shadow:0 18px 60px rgba(0,0,0,.35); }
	dialog::backdrop { background:rgba(0,0,0,.6); }
	.palette { width:min(560px, calc(100% - 32px)); max-height:min(70dvh, 600px); margin: min(18vh, 140px) auto auto; padding:0; overflow:hidden; }
	.palette .command-palette-results { max-height:calc(min(70dvh, 600px) - 108px); overflow-y:auto; }
	.palette-footer { display:flex; gap:18px; padding:11px 16px; border-top:1px solid var(--border); color:var(--muted); font-size:11px; }
	kbd { font:inherit; padding:2px 5px; border:1px solid var(--border); border-radius:4px; }
	.lookup-error { padding:0 16px; color:var(--muted); font-size:12px; }
	.help { width:min(520px, calc(100% - 32px)); max-height:80dvh; margin:auto; padding:24px; overflow-y:auto; }
	.help-heading { display:flex; justify-content:space-between; align-items:center; }.help h2 { margin:0; }.help h3 { margin:22px 0 10px; font-size:13px; }.help p { color:var(--muted); font-size:13px; line-height:1.8; }.help kbd { color:var(--text); }
</style>
