<script>
	import { onDestroy, onMount } from 'svelte';
	import { requestJson } from '#lib/rollcall-api.js';
	import { deliveryText, fetchTelegramStatus, jobSummary, resendLabel, telegramErrorText } from '#lib/telegram.js';

	// Telegram sign-in for the server's own user session (RC-114). Hidden
	// unless the operator set the Telegram app credentials.

	/** @type {import('#lib/telegram.js').TelegramStatus | null} */
	let status = $state(null);
	let phone = $state(''), code = $state(''), password = $state('');
	let busy = $state(false), message = $state('');
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	let alive = true;

	async function load() {
		clearTimeout(timer);
		const next = await fetchTelegramStatus();
		if (!alive) return;
		status = next;
		// Refreshes while something is still sending.
		if (next?.configured && next.jobs.some((job) => job.status === 'queued' || job.status === 'uploading'))
			timer = setTimeout(load, 3000);
	}

	/** @param {string} path @param {Record<string, unknown>} body @param {() => void} [after] */
	async function step(path, body, after) {
		busy = true;
		message = '';
		try {
			/** @type {{status: import('#lib/telegram.js').TelegramAccountStatus, loggedOut?: boolean}} */
			const result = await requestJson('/api/telegram' + path, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});
			after?.();
			if (result.loggedOut === false)
				message = 'Deleted the session here, but Telegram could not be told. End it under Settings → Devices in Telegram.';
		} catch (error) {
			message = telegramErrorText(error);
		} finally {
			busy = false;
			await load();
		}
	}

	/** @param {SubmitEvent} event */
	function submit(event) {
		event.preventDefault();
		if (!status?.configured) return;
		if (status.account === 'disconnected') step('/sign-in', { phone });
		else if (status.account === 'codeSent') step('/sign-in/code', { code }, () => (code = ''));
		else step('/sign-in/password', { password }, () => (password = ''));
	}

	function disconnect() {
		if (!window.confirm('Disconnect Telegram? The server logs this session out on Telegram and deletes it.')) return;
		step('/disconnect', {});
	}

	onMount(load);
	onDestroy(() => {
		alive = false;
		clearTimeout(timer);
	});
</script>

{#if status?.configured}
	<section class="maintenance-tools telegram-account" aria-label="Telegram">
		<h2>Telegram</h2>
		{#if status.account === 'connected'}
			<p>Connected. Library files can be sent to {status.destination}; the copies here are kept.</p>
			<button id="telegram-disconnect" type="button" class="danger" disabled={busy} onclick={disconnect}>Disconnect Telegram</button>
			{#if status.vaultLocked}
				<p>Unlock the Vault to send files or see recent sends.</p>
			{:else if status.jobs.length}
				<details>
					<summary>Recent sends</summary>
					{#each status.jobs as job (job.id)}<p>{jobSummary(job)}</p>{/each}
				</details>
			{/if}
		{:else}
			<form onsubmit={submit}>
				<p>Sign in with your Telegram account so the server can send files to {status.destination}. It uses its own session, encrypted on the server and left out of backups.</p>
				{#if status.account === 'disconnected'}
					<label for="telegram-phone">Phone number with country code</label>
					<input id="telegram-phone" type="tel" autocomplete="tel" inputmode="tel" required maxlength="32" disabled={busy} placeholder="+1 555 010 0000" bind:value={phone} />
				{:else if status.account === 'codeSent'}
					<p id="telegram-delivery" role="status">{deliveryText(status.delivery)}</p>
					<label for="telegram-code">Code from Telegram</label>
					<input id="telegram-code" autocomplete="one-time-code" inputmode="numeric" required maxlength="12" disabled={busy} bind:value={code} />
				{:else}
					<label for="telegram-password">Two-step verification password</label>
					<input id="telegram-password" type="password" autocomplete="current-password" required maxlength="256" disabled={busy} bind:value={password} />
				{/if}
				<button id="telegram-submit" type="submit" disabled={busy}>
					{status.account === 'disconnected' ? 'Send code' : status.account === 'codeSent' ? 'Verify' : 'Sign in'}
				</button>
				{#if status.account === 'codeSent' && status.delivery?.next}
					<button id="telegram-resend" type="button" disabled={busy} onclick={() => step('/sign-in/resend', {})}>{resendLabel(status.delivery.next)}</button>
				{/if}
				{#if status.account !== 'disconnected'}
					<button type="button" disabled={busy} onclick={() => step('/sign-in/cancel', {}, () => { code = ''; password = ''; })}>Cancel</button>
				{/if}
			</form>
		{/if}
		{#if message}<p class="maintenance-error" role="alert">{message}</p>{/if}
	</section>
{/if}
