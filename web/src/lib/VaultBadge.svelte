<script>
	// Marks what is in the Vault, with the sidebar's Vault icon. A person can be
	// there with all or only some of their files. The server leaves both marks
	// out while the Vault is locked.
	/** @type {{of: 'all' | 'some' | 'file'}} */
	let { of } = $props();

	const label = $derived({ all: 'Only in the Vault', some: 'Some files are in the Vault', file: 'In the Vault' }[of]);
</script>

<span class="vault-badge" role="img" aria-label={label} title={label}>
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="M5 7h14v12H5zM8 7V5h8v2M9 12h6M9 15h4" />
	</svg>
	{#if of === 'some'}<span aria-hidden="true">Some</span>{/if}
</span>
