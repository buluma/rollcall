<script>
	import { refreshPhotoSetJob } from '#lib/photo-set-job.svelte.js';
	import { unlockVault } from '#lib/rollcall-api.js';

	// The unlock form of every page that shows Vault content. It unlocks in
	// place, so the page keeps its address, tab and filters.
	/** @type {{purpose: string, onunlock: () => unknown, error?: string, children?: import('svelte').Snippet}} */
	let { purpose, onunlock, error = $bindable(''), children } = $props();
	let password = $state('');
	let submitting = $state(false);

	/** @param {SubmitEvent} event */
	async function submit(event) {
		event.preventDefault();
		submitting = true;
		error = '';
		try {
			await unlockVault(password);
			password = '';
			// Sets of Vault videos were not mentioned until now.
			void refreshPhotoSetJob();
			await onunlock();
		} catch (err) {
			error = (err instanceof Error && err.message) || 'Unlock failed.';
		} finally {
			submitting = false;
		}
	}
</script>

<section id="vault-locked-panel" class="vault-lock-panel" aria-labelledby="vault-lock-title">
	<div class="app-dialog-box vault-lock-box">
		<div class="app-dialog-header"><div><h2 id="vault-lock-title">Vault locked</h2><p>Enter the Vault password to {purpose}.</p></div></div>
		<form id="vault-unlock-form" onsubmit={submit}>
			<label for="vault-unlock-password">Vault password</label>
			<input id="vault-unlock-password" type="password" autocomplete="current-password" bind:value={password} aria-invalid={Boolean(error)} aria-describedby={error ? 'vault-unlock-status' : undefined} required />
			{#if error}<span id="vault-unlock-status" class="download-status" role="alert">{error}</span>{/if}
			<div class="auth-dialog-actions"><button class="primary-action" type="submit" disabled={submitting}>{submitting ? 'Unlocking…' : 'Unlock'}</button>{@render children?.()}</div>
		</form>
	</div>
</section>

<style>
	.vault-lock-panel { position: static; display: flex; justify-content: center; padding: 32px 0; }
	.vault-lock-panel .vault-lock-box { max-width: 520px; padding: 24px; border: 1px solid var(--border); border-radius: 12px; background: var(--card-bg); }
</style>
