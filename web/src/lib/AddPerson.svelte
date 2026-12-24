<script>
	import { onMount } from 'svelte';
	import PersonPicker from '#lib/PersonPicker.svelte';
	import { exactPerson, personLabel } from '#lib/person-picker.js';
	import { requestJson } from '#lib/rollcall-api.js';
	/** @typedef {import('#lib/person-picker.js').PickerPerson} PickerPerson */

	// The media viewer's "Add a person" form for Vault files: names who is in a
	// file by hand, for files where face detection finds nobody. A new name
	// creates a person; an existing one gets the file added.

	/** @type {{url: string, persons: {id: string, name?: string, linked?: boolean}[], onchange: () => unknown}} */
	let { url, persons, onchange } = $props();

	let people = $state(/** @type {PickerPerson[]} */ ([]));
	let name = $state('');
	let picked = $state(/** @type {PickerPerson | null} */ (null));
	let loaded = $state(false);
	let busy = $state(false);
	let message = $state('');
	let failed = $state(false);
	/** @type {HTMLFormElement} */
	let form;

	const linked = $derived(persons.filter((person) => person.linked));
	// A picked row settles which of two people with the same name is meant.
	const target = $derived(picked && personLabel(picked) === name.trim() ? picked : exactPerson(people, name));

	/** @param {string} path @param {string} method @param {object} body */
	const send = (path, method, body) =>
		requestJson(`/api/media/persons${path}`, {
			method,
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});

	/** @param {() => Promise<string>} action */
	async function run(action) {
		if (busy) return;
		busy = true;
		failed = false;
		message = '';
		try {
			message = await action();
			await onchange();
		} catch (err) {
			failed = true;
			message = /** @type {Error} */ (err).message || 'Could not save the change.';
		} finally {
			busy = false;
		}
	}

	/** @param {SubmitEvent} event */
	function add(event) {
		event.preventDefault();
		// Until the list is in, an existing name would look new and be created twice.
		if (!loaded) return;
		const typed = name.trim();
		if (!typed) {
			failed = true;
			message = 'Type a name first.';
			return;
		}
		const existing = target;
		void run(async () => {
			if (existing) {
				await send(`/${encodeURIComponent(existing.id)}/media`, 'POST', { url });
			} else {
				/** @type {{person: PickerPerson}} */
				const { person } = await send('', 'POST', { name: typed, url });
				people = [...people, { ...person, count: 0 }];
			}
			name = '';
			picked = null;
			return existing ? `Added this file to ${personLabel(existing)}.` : `Created ${typed}.`;
		});
	}

	/** @param {{id: string, name?: string}} person */
	function remove(person) {
		void run(async () => {
			/** @type {{removed: boolean}} */
			const { removed } = await send(`/${encodeURIComponent(person.id)}/media`, 'DELETE', { url });
			if (removed) people = people.filter((item) => item.id !== person.id);
			return removed
				? `Removed ${personLabel(person)}, who had no other files.`
				: `Removed this file from ${personLabel(person)}.`;
		});
	}

	onMount(() => {
		let live = true;
		// People moved into the Vault are listed separately from everyone else.
		Promise.all([requestJson('/api/media/persons-names'), requestJson('/api/media/vault/persons')])
			.then((lists) => {
				if (!live) return;
				people = lists.flatMap((list) => list?.persons || []);
				loaded = true;
			})
			.catch((err) => {
				if (!live) return;
				failed = true;
				message = `People could not be loaded: ${err.message}`;
			});
		return () => {
			live = false;
		};
	});
</script>

<form bind:this={form} class="moment-capture" aria-label="Add a person" onsubmit={add}>
	<div class="lightbox-meta-heading">Add a person</div>
	<PersonPicker {people} allowNew label="Person's name" placeholder="New or existing name" bind:value={name} onpick={(person) => (picked = person)} onnomatch={() => form.requestSubmit()} />
	<button type="submit" class="primary-action" disabled={busy || !loaded}>{busy ? 'Saving…' : target ? `Add to ${personLabel(target)}` : 'Create person'}</button>
	{#if message}<p class="moment-capture-status" class:maintenance-error={failed} role={failed ? 'alert' : 'status'}>{message}</p>{/if}
	{#each linked as person (person.id)}
		<button type="button" class="add-person-remove" disabled={busy} onclick={() => remove(person)}>Remove {personLabel(person)} from this file</button>
	{/each}
</form>

<style>
	/* Undo is a quiet text link next to the red primary action. The viewer panel
	   is dark in both themes, so the colors are fixed. */
	.add-person-remove {
		align-self: flex-start;
		padding: 0;
		border: none;
		background: none;
		color: #b8b8be;
		font-size: 11px;
		text-align: left;
		text-decoration: underline;
		cursor: pointer;
	}
	.add-person-remove:hover {
		background: none;
		color: #f0f0f2;
	}
</style>
