<script>
	import { onMount, setContext, tick } from 'svelte';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import Sidebar from '#lib/Sidebar.svelte';
	import AddMediaDialog from '#lib/AddMediaDialog.svelte';
	import CommandPalette from '#lib/CommandPalette.svelte';
	import MediaViewer from '#lib/MediaViewer.svelte';
	import TrashNotice from '#lib/TrashNotice.svelte';
	import { VAULT_EVENT_KEY, notifyMediaChanged, requestJson, clearStoredToken, getAuthStatus, passwordLogin, setStoredToken } from '#lib/rollcall-api.js';

	/** @type {{children: import('svelte').Snippet}} */
	let { children } = $props();
	let phase = $state('loading');
	let configured = $state(false);
	/** @type {import('#lib/rollcall-api.js').AuthStatus} */
	let authStatus = $state({ configured: false, required: false, authenticated: false, via: null });
	let peopleReady = $state(false);
	setContext('rollcall-shell', {
		getAuthStatus: () => authStatus,
		peopleLoaded: () => { peopleReady = true; }
	});
	let password = $state('');
	let token = $state('');
	let error = $state('');
	let submitting = $state(false);
	// Page titles shown in the sticky top bar. The person page is left out
	// because it has its own sticky header; error pages fill the screen.
	/** @type {Record<string, string>} */
	const PAGE_TITLES = {
		'/': 'People',
		'/library': 'Library',
		'/vault': 'Vault',
		'/vault/trash': 'Vault trash',
		'/search': 'Search',
		'/albums': 'Albums',
		'/albums/browse': 'Album',
		'/albums/files/[id]': 'Album',
		'/albums/moments/[id]': 'Moment album',
		'/favorites': 'Favorites',
		'/overview': 'Slideshow',
		'/review': 'Review',
		'/duplicates': 'Duplicates',
		'/following': 'Following',
		'/downloads': 'Downloads',
		'/maintenance': 'Maintenance',
		'/similar': 'More like this',
		'/sound': 'Same sound'
	};
	const pageTitle = $derived(page.error ? '' : PAGE_TITLES[page.route.id || ''] || '');
	const OFFLINE_ERROR = 'Could not connect to Rollcall. Check the connection and try again.';
	let revision = 0;
	let handledAddMediaUrl = '';
	$effect(() => {
		const url = page.url;
		if (phase !== 'ready' || url.searchParams.get('addMedia') !== '1' || handledAddMediaUrl === url.href) return;
		handledAddMediaUrl = url.href;
		const next = new URL(url.href); next.searchParams.delete('addMedia');
		void tick().then(() => { window.dispatchEvent(new Event('rollcall-add-media')); return goto(`${next.pathname}${next.search}${next.hash}`, { replaceState: true }); });
	});

	async function checkAuth() {
		const current = ++revision;
		try {
			const status = await getAuthStatus();
			if (current !== revision) return;
			configured = Boolean(status.configured);
			authStatus = status;
			phase = (status.required ?? status.configured) && !status.authenticated ? 'signin' : 'ready';
			if (phase !== 'ready') peopleReady = false;
			error = '';
		} catch {
			if (current !== revision) return;
			phase = 'offline';
			peopleReady = false;
			error = OFFLINE_ERROR;
		}
	}

	/** @param {HTMLInputElement} input */
	function focusCredential(input) {
		const focus = () => input.focus({ preventScroll: true });
		// A sign-in form can mount behind the cover when a session expires.
		if (document.documentElement.hasAttribute('data-covered')) {
			window.addEventListener('rollcall-uncovered', focus, { once: true });
			return { destroy: () => window.removeEventListener('rollcall-uncovered', focus) };
		}
		focus();
	}

	/** @param {SubmitEvent} event */
	async function signIn(event) {
		event.preventDefault();
		if (submitting) return;
		submitting = true;
		error = '';
		try {
			if (configured) await passwordLogin(password);
			else setStoredToken(token.trim());
			const status = await getAuthStatus();
			if (!status.authenticated) throw new Error('Sign-in was not accepted.');
			authStatus = status;
			password = '';
			token = '';
			revision++;
			phase = 'ready';
		} catch (err) {
			if (!configured) clearStoredToken({ silent: true });
			error = err instanceof Error ? err.message : 'Sign-in failed. Please try again.';
		} finally {
			submitting = false;
		}
	}

	const inAlbums = $derived(page.url.pathname.startsWith('/albums'));
	let vaultRevision = 0;
	/** @type {boolean | undefined} */
	let wasLocked;

	async function checkAlbumVault() {
		const current = ++vaultRevision;
		try {
			const status = await requestJson('/api/vault/status');
			if (current !== vaultRevision) return;
			const locked = Boolean(status.configured && !status.unlocked);
			if (wasLocked !== undefined && locked !== wasLocked) {
				if (locked) window.dispatchEvent(new Event('rollcall-vault-locked'));
				else notifyMediaChanged();
			}
			wasLocked = locked;
		} catch {
			// A failed status check says nothing about a change in access.
		}
	}

	// The Hide cover (static/hide-screen.js) is not a lock. A sign-in or Vault
	// that ran out under it must show its prompt, never the page from before.
	const CHECK_TIMEOUT_MS = 8000;
	/** Whether the Vault was already locked when the page was hidden; if unknown, no. */
	let lockedBefore = Promise.resolve(false);

	async function vaultLocked() {
		const status = await requestJson('/api/vault/status');
		return Boolean(status.configured && !status.unlocked);
	}

	function noteVault() {
		lockedBefore = phase === 'ready' ? vaultLocked().catch(() => false) : Promise.resolve(false);
	}

	async function checkBeforeReturn() {
		// Any other phase shows no content.
		if (phase !== 'ready') return;
		const check = async () => {
			const status = await getAuthStatus();
			if ((status.required ?? status.configured) && !status.authenticated) return 'signin';
			return (await vaultLocked()) && !(await lockedBefore) ? 'locked' : 'ready';
		};
		/** @type {string} */
		let result;
		try {
			result = await Promise.race([
				check(),
				new Promise((_, reject) => setTimeout(reject, CHECK_TIMEOUT_MS))
			]);
		} catch {
			result = 'offline';
		}
		// A refused request has already led to the sign-in.
		if (phase !== 'ready' || result === 'ready') return;
		revision++;
		peopleReady = false;
		error = result === 'offline' ? OFFLINE_ERROR : '';
		if (result !== 'locked') {
			phase = result;
			await tick();
			return;
		}
		window.dispatchEvent(new Event('rollcall-vault-locked'));
		// Some pages keep their list until the reload is done, so start them anew.
		phase = 'loading';
		await tick();
		phase = 'ready';
		await tick();
	}

	$effect(() => {
		if (phase !== 'ready' || !inAlbums) return;
		wasLocked = undefined;
		void checkAlbumVault();
		return () => { vaultRevision++; };
	});

	onMount(() => {
		document.documentElement.dataset.rollcallSvelte = 'true';
		const authLost = () => {
			revision++;
			phase = 'signin';
			peopleReady = false;
			password = '';
			token = '';
			error = '';
		};
		const recheck = () => {
			if (document.hidden || phase !== 'ready') return;
			void checkAuth();
			if (inAlbums) void checkAlbumVault();
		};
		/** @param {StorageEvent} event */
		const storageChanged = (event) => {
			if (event.key === 'rollcall-auth-event') authLost();
			if (event.key !== VAULT_EVENT_KEY || !event.newValue) return;
			vaultRevision++;
			wasLocked = event.newValue.startsWith('locked:');
			if (wasLocked) window.dispatchEvent(new Event('rollcall-vault-locked'));
			else if (inAlbums) notifyMediaChanged();
		};
		const coverLifting = (/** @type {Event} */ event) => /** @type {CustomEvent<{waitUntil: (check: Promise<void>) => void}>} */ (event).detail.waitUntil(checkBeforeReturn());
		window.addEventListener('rollcall-covered', noteVault);
		window.addEventListener('rollcall-cover-lifting', coverLifting);
		window.addEventListener('rollcall-auth-lost', authLost);
		window.addEventListener('storage', storageChanged);
		document.addEventListener('visibilitychange', recheck);
		void checkAuth().then(() => {
			// Loaded while hidden: the page under the cover starts now.
			if (document.documentElement.hasAttribute('data-covered')) noteVault();
		});
		return () => { delete document.documentElement.dataset.rollcallSvelte; revision++; window.removeEventListener('rollcall-covered', noteVault); window.removeEventListener('rollcall-cover-lifting', coverLifting); window.removeEventListener('rollcall-auth-lost', authLost); window.removeEventListener('storage', storageChanged); document.removeEventListener('visibilitychange', recheck); };
	});
</script>

<svelte:head>
	{#if phase !== 'ready'}
		<title>{phase === 'signin' ? 'Sign in · Rollcall' : phase === 'offline' ? 'Unable to connect · Rollcall' : 'Rollcall'}</title>
	{/if}
</svelte:head>

{#if phase === 'ready'}
	<Sidebar authVia={authStatus.via || ''} deferStorage={page.route.id === '/' && !peopleReady} />
	<div class="main-content" id="main-content">
		{#if pageTitle}
			<header class="app-top-bar">
				<h1>{pageTitle}</h1>
				<!-- This branch only renders after a successful auth check; a failed one replaces the whole shell. -->
				<span class="api-status" role="status"><span class="api-status-dot" aria-hidden="true"></span>Connected</span>
				<button type="button" class="secondary" aria-label="Hide page" title="Hide page (`)" onclick={() => window.dispatchEvent(new Event('rollcall-hide'))}>Hide</button>
			</header>
		{/if}
		{@render children()}
	</div>
	<AddMediaDialog />
	<CommandPalette />
	<MediaViewer />
	<TrashNotice />
{:else}
	<main class="auth-screen">
		<div class="auth-brand" aria-label="Rollcall">rollcall<span>.</span></div>
		<section class="auth-card" aria-labelledby="auth-screen-title">
			<div class="auth-mark" aria-hidden="true">✦</div>
			{#if phase === 'loading'}
				<h1 id="auth-screen-title">Connecting to Rollcall</h1>
				<p role="status">Checking your session…</p>
			{:else if phase === 'offline'}
				<h1 id="auth-screen-title">Unable to connect</h1>
				<p role="alert">{error}</p>
				<button class="primary-action" type="button" onclick={checkAuth}>Try again</button>
			{:else}
				<h1 id="auth-screen-title">Welcome back</h1>
				<p>Sign in to access your Rollcall library.</p>
				<form onsubmit={signIn}>
					{#if configured}
						<label for="shell-password">App password</label>
						<input id="shell-password" type="password" autocomplete="current-password" placeholder="Enter your password" use:focusCredential bind:value={password} required />
					{:else}
						<label for="shell-token">API token</label>
						<input id="shell-token" type="password" autocomplete="current-password" placeholder="Enter your API token" use:focusCredential bind:value={token} required />
					{/if}
					{#if error}<p class="auth-error" role="alert">{error}</p>{/if}
					<button class="primary-action" type="submit" disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in'}</button>
				</form>
			{/if}
		</section>
	</main>
{/if}

<style>
	.auth-screen { min-height:100dvh; display:grid; place-items:center; padding:80px 20px 40px; }
	.auth-brand { position:absolute; top:28px; left:clamp(24px, 5vw, 64px); color:var(--text); font-size:20px; font-weight:700; letter-spacing:-.06em; }
	.auth-brand span { color:var(--accent); }
	.auth-card { width:min(100%, 430px); padding:clamp(28px, 5vw, 42px); border:1px solid var(--border); border-radius:16px; background:var(--card-bg); box-shadow:0 18px 60px rgba(0,0,0,.18); }
	.auth-mark { display:grid; place-items:center; width:44px; height:44px; border-radius:12px; background:color-mix(in srgb, var(--accent) 15%, var(--card-bg)); color:var(--accent); font-size:22px; }
	.auth-card h1 { margin:24px 0 8px; font-size:24px; letter-spacing:-.04em; }
	.auth-card p { margin:0; color:var(--muted); line-height:1.6; }
	.auth-card form { display:grid; gap:10px; margin-top:28px; }
	.auth-card label { font-size:12px; font-weight:600; }
	.auth-card input { width:100%; min-height:44px; }
	.auth-card button { width:100%; min-height:44px; margin-top:10px; font-size:13px; font-weight:600; }
	.auth-card .auth-error { color:var(--danger); font-size:12px; }
</style>
