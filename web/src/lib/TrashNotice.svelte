<script>
	// Says that deleted Vault files went to the trash, whichever page deleted
	// them. requestJson() announces it from the server's answer.
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	let count = $state(0);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	const hide = () => { count = 0; };
	onMount(() => {
		const show = (/** @type {Event} */ event) => {
			clearTimeout(timer);
			count = /** @type {CustomEvent<number>} */ (event).detail;
			timer = setTimeout(hide, 8000);
		};
		window.addEventListener('rollcall-vault-trashed', show);
		window.addEventListener('rollcall-vault-locked', hide);
		return () => {
			clearTimeout(timer);
			window.removeEventListener('rollcall-vault-trashed', show);
			window.removeEventListener('rollcall-vault-locked', hide);
		};
	});
</script>

{#if count && page.route.id !== '/vault/trash'}
	<div class="toast-container trash-notice"><div class="toast" role="status">
		<span>{count === 1 ? 'The Vault file' : `${count} Vault files`} went to the trash. <a href="/vault/trash" onclick={hide}>Open trash</a></span>
		<button type="button" class="toast-dismiss" aria-label="Dismiss" onclick={hide}>×</button>
	</div></div>
{/if}

<style>
	/* The other corner, so it never covers a page's own message. */
	.trash-notice { right:auto; left:calc(50% - 150px); }
	a { color:var(--accent); }
</style>
