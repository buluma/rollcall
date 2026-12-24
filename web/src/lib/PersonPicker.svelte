<script>
	// A searchable person picker for "Merge into…" and "Move to…", in place of
	// the browser's <datalist> (unstyled, and it listed every person at once).
	// Each row shows the person's cover and face count. With an empty field it
	// lists `loadSuggestions` results (people who look alike) when given.
	// The list is a manual popover so card menus and panels can't clip it.
	import { onDestroy, tick } from 'svelte';
	import { matchPeople, personLabel } from '#lib/person-picker.js';
	/** @typedef {import('#lib/person-picker.js').PickerPerson} PickerPerson */

	/**
	 * @type {{
	 *   people?: PickerPerson[],
	 *   excludeId?: string,
	 *   loadSuggestions?: () => Promise<PickerPerson[]>,
	 *   label: string,
	 *   placeholder?: string,
	 *   title?: string,
	 *   disabled?: boolean,
	 *   id?: string,
	 *   class?: string,
	 *   value?: string | undefined,
	 *   allowNew?: boolean,
	 *   onpick: (person: PickerPerson) => void,
	 *   onnomatch?: () => void
	 * }}
	 */
	let {
		people = [],
		excludeId = undefined,
		loadSuggestions = undefined,
		label,
		placeholder = 'Choose a person…',
		title = undefined,
		disabled = false,
		id = undefined,
		class: inputClass = '',
		// No fallback: callers bind per-row drafts that start undefined.
		value = $bindable(),
		// Keep a typed name that matches nobody, for callers that can create one.
		allowNew = false,
		onpick,
		onnomatch = undefined
	} = $props();

	const uid = $props.id();
	const listId = `${uid}-people`;
	/** @type {HTMLInputElement} */
	let input;
	/** @type {HTMLDivElement} */
	let list;
	let open = $state(false);
	// Rows render from the first open on and stay after closing: a picked
	// row must still be in the page when the click reaches handlers that
	// check where it landed (the People card menu closes on outside clicks).
	let rendered = $state(false);
	let active = $state(0);
	/** @type {PickerPerson[]} */
	let suggestions = $state([]);
	let suggestionsState = $state(/** @type {'idle' | 'loading' | 'done'} */ ('idle'));

	let query = $derived((value || '').trim());
	let rows = $derived(
		query ? matchPeople(people, query, { excludeId }) : suggestions.filter((person) => person.id !== excludeId)
	);

	async function fetchSuggestions() {
		if (!loadSuggestions || suggestionsState !== 'idle') return;
		suggestionsState = 'loading';
		try {
			suggestions = await loadSuggestions();
		} catch {
			// Suggestions are a shortcut; searching still works without them.
			suggestions = [];
		}
		suggestionsState = 'done';
	}

	function place() {
		if (!open || !input || !list) return;
		const rect = input.getBoundingClientRect();
		const width = Math.max(rect.width, 280);
		const below = window.innerHeight - rect.bottom;
		list.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
		list.style.width = `${width}px`;
		if (below < 240 && rect.top > below) {
			list.style.top = 'auto';
			list.style.bottom = `${window.innerHeight - rect.top + 4}px`;
			list.style.maxHeight = `${Math.min(360, rect.top - 12)}px`;
		} else {
			list.style.bottom = 'auto';
			list.style.top = `${rect.bottom + 4}px`;
			list.style.maxHeight = `${Math.min(360, below - 12)}px`;
		}
	}

	async function show() {
		if (disabled) return;
		void fetchSuggestions();
		if (!open) {
			open = true;
			rendered = true;
			active = 0;
			await tick();
			if (!open) return;
			list.showPopover();
		}
		place();
	}

	function hide() {
		if (!open) return;
		open = false;
		if (list?.matches(':popover-open')) list.hidePopover();
	}

	/** @param {PickerPerson} person */
	function pick(person) {
		value = personLabel(person);
		hide();
		onpick(person);
	}

	/** @param {KeyboardEvent} event */
	function keydown(event) {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (!open) {
				void show();
				return;
			}
			if (rows.length) active = (active + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
		} else if (event.key === 'Enter') {
			event.preventDefault();
			const person = open ? rows[active] : undefined;
			if (person) pick(person);
			else if (query) {
				if (!allowNew) value = '';
				hide();
				onnomatch?.();
			}
		} else if (event.key === 'Escape' && open) {
			// Close only the list, not the menu, panel or dialog around it.
			event.preventDefault();
			event.stopPropagation();
			hide();
		} else if (event.key === 'Tab') {
			hide();
		}
	}

	$effect(() => {
		if (!open) return;
		const reposition = () => place();
		window.addEventListener('resize', reposition);
		window.addEventListener('scroll', reposition, true);
		return () => {
			window.removeEventListener('resize', reposition);
			window.removeEventListener('scroll', reposition, true);
		};
	});

	onDestroy(hide);
</script>

<input
	bind:this={input}
	bind:value
	{id}
	class={inputClass}
	type="text"
	role="combobox"
	aria-label={label}
	aria-autocomplete="list"
	aria-expanded={open}
	aria-controls={listId}
	aria-activedescendant={open && rows[active] ? `${listId}-${active}` : undefined}
	autocomplete="off"
	spellcheck="false"
	{placeholder}
	{title}
	{disabled}
	onfocus={() => void show()}
	onclick={() => void show()}
	oninput={() => {
		active = 0;
		void show();
	}}
	onkeydown={keydown}
	onblur={hide}
/>
<div bind:this={list} id={listId} class="person-picker-list" popover="manual" role="listbox" aria-label={label}>
	{#if rendered}
		{#if !query && rows.length}<div class="person-picker-section" role="presentation">Looks similar</div>{/if}
		{#each rows as person, index (person.id)}
			<button
				type="button"
				tabindex="-1"
				id={`${listId}-${index}`}
				role="option"
				aria-selected={index === active}
				class="person-picker-option"
				class:active={index === active}
				onmousedown={(event) => event.preventDefault()}
				onmouseenter={() => (active = index)}
				onclick={() => pick(person)}
			>
				{#if person.faceUrl}<img src={person.faceUrl} alt="" loading="lazy" />{:else}<span class="person-picker-avatar" aria-hidden="true">{personLabel(person).replace(/^@/, '').slice(0, 1).toUpperCase()}</span>{/if}
				<span class="person-picker-name">{personLabel(person)}</span>
				<span class="person-picker-meta">
					{#if typeof person.count === 'number'}{person.count} face{person.count === 1 ? '' : 's'}{/if}{#if typeof person.confidence === 'number'}{` · ${Math.round(person.confidence * 100)}% alike`}{/if}
				</span>
			</button>
		{/each}
		{#if !rows.length}
			<div class="person-picker-empty" role="presentation">
				{#if query}No matching people.{:else if suggestionsState === 'loading'}Finding look-alikes…{:else}Type to search {people.length} {people.length === 1 ? 'person' : 'people'}.{/if}
			</div>
		{/if}
	{/if}
</div>
