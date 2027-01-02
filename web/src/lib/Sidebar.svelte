<script>
	import { MediaQuery } from 'svelte/reactivity';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import PhotoSetIndicator from '#lib/PhotoSetIndicator.svelte';
	import { clearStoredToken, passwordLogout, requestJson } from '#lib/rollcall-api.js';

	/** @type {{authVia: string, deferStorage: boolean}} */
	let { authVia, deferStorage } = $props();

	const groups = [
		{
			label: 'Browse',
			items: [
				{ label: 'People', tab: 'people', icon: 'people' },
				{ label: 'Library', tab: 'photos', icon: 'photos' },
				{ label: 'Vault', tab: 'vault', icon: 'vault' },
				{ label: 'Search', tab: 'search', icon: 'search' },
				{ label: 'Albums', tab: 'albums', icon: 'albums' },
				{ label: 'Favorites', tab: 'favorites', icon: 'favorites' },
				{ label: 'Slideshow', tab: 'overview', icon: 'slideshow' }
			]
		},
		{
			label: 'Review',
			items: [
				{ label: 'Review queues', tab: 'review', icon: 'review' },
				{ label: 'Duplicates', tab: 'duplicates', icon: 'duplicates' }
			]
		},
		{
			label: 'Manage',
			items: [
				{ label: 'Following', tab: 'following', icon: 'following' },
				{ label: 'Downloads', tab: 'downloads', icon: 'downloads' },
				{ label: 'Maintenance', tab: 'maintenance', icon: 'maintenance' }
			]
		}
	];

	let collapsed = $state(false);
	const mobile = new MediaQuery('(max-width: 768px)', false);
	// The server renders the desktop toggle; keep the first client render
	// identical so hydration matches, then switch once mounted.
	let mounted = $state(false);
	const isMobile = $derived(mounted && mobile.current);
	let mobileOpen = $state(false);
	let reviewCount = $state(0);
	let storage = $state('…');
	let statusState = $state('loading');
	let statusText = $state('Loading status…');
	// Shown on every page so an indexing run started elsewhere (another tab,
	// a cron download's auto-index) is visible, not only from the Library.
	let indexingProgress = $state('');
	let authError = $state('');
	let signingOut = $state(false);
	let shortcutHint = $state('Ctrl+K');

	/** @param {number} bytes */
	function formatBytes(bytes) {
		if (!Number.isFinite(bytes) || bytes < 0) return '?';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		let unit = 0;
		while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
		return `${bytes.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
	}

	async function signOut() {
		if (signingOut) return;
		signingOut = true;
		authError = '';
		try {
			if (authVia === 'token') clearStoredToken();
			else await passwordLogout();
		} catch {
			authError = 'Sign-out failed. Please try again.';
		} finally {
			signingOut = false;
		}
	}

	/** @param {{tab: string}} item */
	function itemHref(item) {
		if (item.tab === 'people') return '/';
		if (item.tab === 'photos') return '/library';
		if (item.tab === 'vault') return '/vault';
		if (item.tab === 'search') return '/search';
		if (item.tab === 'review') return '/review';
		if (item.tab === 'duplicates') return '/duplicates';
		if (item.tab === 'overview') return '/overview';
		if (item.tab === 'following') return '/following';
		if (item.tab === 'downloads') return '/downloads';
		if (item.tab === 'maintenance') return '/maintenance';
		if (item.tab === 'albums') return '/albums';
		if (item.tab === 'favorites') return '/favorites';
		return '/';
	}

	/** @param {{tab: string}} item */
	function itemIsActive(item) {
		const pathname = page.url.pathname;
		if (item.tab === 'people') return pathname === '/' || pathname.startsWith('/person/');
		if (item.tab === 'photos') return pathname === '/library';
		if (item.tab === 'vault') return pathname === '/vault' || pathname.startsWith('/vault/');
		if (item.tab === 'search') return pathname === '/search';
		if (item.tab === 'review') return pathname === '/review';
		if (item.tab === 'duplicates') return pathname === '/duplicates';
		if (item.tab === 'overview') return pathname === '/overview';
		if (item.tab === 'following') return pathname === '/following';
		if (item.tab === 'downloads') return pathname === '/downloads' || pathname.startsWith('/downloads/');
		if (item.tab === 'maintenance') return pathname === '/maintenance';
		if (item.tab === 'albums') return pathname === '/albums' || pathname.startsWith('/albums/');
		return item.tab === 'favorites' && pathname === '/favorites';
	}

	/** @param {{tab: string}} item */
	function itemRequiresReload(item) {
		return !['people', 'photos', 'vault', 'search', 'albums', 'favorites', 'review', 'duplicates', 'overview', 'following', 'downloads', 'maintenance'].includes(item.tab);
	}

	$effect(() => {
		if (mobile.current) {
			collapsed = false;
		} else {
			mobileOpen = false;
			try {
				collapsed = localStorage.getItem('sidebarCollapsed') === 'true';
			} catch {
				collapsed = false;
			}
		}
	});

	const STORAGE_DEFER_LIMIT_MS = 3000;
	let storageRequested = false;
	async function refreshStorage() {
		try { storage = formatBytes((await requestJson('/api/media/storage-stats')).mediaBytes); }
		catch { storage = 'unknown'; }
	}

	$effect(() => {
		if (storageRequested) return;
		const startStorage = () => {
			storageRequested = true;
			void refreshStorage();
		};
		if (deferStorage) {
			const timer = window.setTimeout(startStorage, STORAGE_DEFER_LIMIT_MS);
			return () => window.clearTimeout(timer);
		}
		startStorage();
	});

	onMount(() => {
		mounted = true;
		shortcutHint = /Mac|iPhone|iPad|iPod/.test(navigator.platform || '') ? '⌘K' : 'Ctrl+K';
		const loadReviewCount = async () => {
			try {
				const counts = await requestJson('/api/sidebar-counts');
				reviewCount = ['unknown', 'review', 'inbox'].reduce(
					(total, key) => total + (Number.isFinite(counts[key]) ? counts[key] : 0),
					0
				);
			} catch {
				reviewCount = 0;
			}
		};
		const refreshStatus = async () => {
			try {
				const status = await requestJson('/api/media/index-status');
				statusState = status.error ? 'warning' : 'healthy';
				statusText = [`sidecar: ${status.sidecar}`, `model: ${status.model}`, status.running ? `indexing: ${status.done}/${status.total} (${status.phase})` : 'idle', ...(status.error ? [`last error: ${status.error}`] : [])].join(' · ');
				indexingProgress = status.running ? `Indexing ${status.done}/${status.total}` : '';
			} catch (error) {
				statusState = 'error';
				statusText = `Status unavailable: ${error instanceof Error ? error.message : 'unknown error'}`;
				indexingProgress = '';
			}
		};

		window.addEventListener('inbox-reviewed', loadReviewCount);
		const mediaChanged = () => {
			void loadReviewCount();
			if (storageRequested) void refreshStorage();
			void refreshStatus();
		};
		window.addEventListener('rollcall-media-changed', mediaChanged);
		loadReviewCount();
		refreshStatus();
		const timer = window.setInterval(() => { if (!document.hidden) { loadReviewCount(); refreshStatus(); } }, 15000);
		return () => { window.clearInterval(timer); window.removeEventListener('inbox-reviewed', loadReviewCount); window.removeEventListener('rollcall-media-changed', mediaChanged); };
	});

	function toggleSidebar() {
		if (mobile.current) {
			mobileOpen = !mobileOpen;
			return;
		}
		collapsed = !collapsed;
		try {
			localStorage.setItem('sidebarCollapsed', String(collapsed));
		} catch {
			// The toggle still works for this page load when storage is unavailable.
		}
	}

	function closeMobileSidebar() {
		mobileOpen = false;
	}


</script>

<nav
	class="sidebar"
	class:collapsed
	class:mobile-open={mobileOpen}
	id="sidebar"
	aria-label="Main navigation"
>
	<div class="sidebar-header">
		<h1 class="rollcall-wordmark" aria-label="Rollcall">rollcall<span>.</span></h1>
		<button
			type="button"
			class="sidebar-toggle"
			id="sidebar-toggle"
			aria-label={isMobile ? (mobileOpen ? 'Close navigation' : 'Open navigation') : 'Toggle navigation'}
			aria-expanded={isMobile ? mobileOpen : !collapsed}
			onclick={toggleSidebar}
		>
			{isMobile ? (mobileOpen ? '×' : '☰') : collapsed ? '▶' : '◀'}
		</button>
	</div>

	<button type="button" class="sidebar-search-trigger" onclick={() => { closeMobileSidebar(); window.dispatchEvent(new Event('rollcall-open-palette')); }}>
		<span class="sidebar-icon" aria-hidden="true">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
				<circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
			</svg>
		</span>
		Search Rollcall… <kbd>{shortcutHint}</kbd>
	</button>
	{#if indexingProgress}<div class="sidebar-jobs" role="status">{indexingProgress}</div>{/if}
	<PhotoSetIndicator onopen={closeMobileSidebar} />

	<div class="sidebar-nav">
		{#each groups as group (group.label)}
			<div class="sidebar-group">
				<p class="sidebar-group-label">{group.label}</p>
				{#each group.items as item (item.tab)}
					<a
						href={itemHref(item)}
						data-sveltekit-reload={itemRequiresReload(item) ? true : undefined}
						class="sidebar-item"
						class:active={itemIsActive(item)}
						aria-current={itemIsActive(item) ? 'page' : undefined}
						aria-label={item.tab === 'review' ? item.label : undefined}
						aria-describedby={item.tab === 'review' && reviewCount > 0 ? 'review-count' : undefined}
						title={item.label}
						onclick={closeMobileSidebar}
					>
						<span class="sidebar-icon" aria-hidden="true">
							<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
								{#if item.icon === 'people'}
									<circle cx="12" cy="8" r="4" /><path d="M4 20c0-4 4-6 8-6s8 2 8 6" />
								{:else if item.icon === 'photos'}
									<path d="M4 8a2 2 0 0 1 2-2h2l1.5-2h5L16 6h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8z" /><circle cx="12" cy="12.5" r="3.2" />
								{:else if item.icon === 'vault'}
									<path d="M5 7h14v12H5zM8 7V5h8v2M9 12h6M9 15h4" />
								{:else if item.icon === 'search'}
									<circle cx="11" cy="11" r="7" /><path d="M21 21l-4.35-4.35" />
								{:else if item.icon === 'albums'}
									<path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6z" />
								{:else if item.icon === 'favorites'}
									<path d="M12 3l2.6 5.9 6.4.6-4.8 4.3 1.4 6.3L12 16.9 6.4 20.1l1.4-6.3-4.8-4.3 6.4-.6L12 3z" />
								{:else if item.icon === 'slideshow'}
									<circle cx="12" cy="12" r="9" /><path d="M10 8.5l6 3.5-6 3.5v-7z" />
								{:else if item.icon === 'review'}
									<path d="M9 11l2 2 4-4" /><circle cx="12" cy="12" r="9" />
								{:else if item.icon === 'duplicates'}
									<rect x="7" y="7" width="12" height="12" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" />
								{:else if item.icon === 'downloads'}
									<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
								{:else if item.icon === 'following'}
									<circle cx="9" cy="8" r="3.2" /><path d="M3 19c0-3.2 2.7-5 6-5s6 1.8 6 5" /><circle cx="17.5" cy="9" r="2.6" /><path d="M15 19c.2-2.6 1.8-4 3.8-4.4" />
								{:else}
									<path d="M12 3v4M12 17v4M3 12h4M17 12h4" /><circle cx="12" cy="12" r="4" />
								{/if}
							</svg>
						</span>
						<span class="sidebar-label">{item.label}</span>
						{#if item.tab === 'review' && reviewCount > 0}
							<span id="review-count" class="sidebar-count" aria-label={`${reviewCount} items to review`}>{reviewCount}</span>
						{/if}
					</a>
				{/each}
			</div>
		{/each}
	</div>

	<button type="button" class="sidebar-add-media" onclick={() => { closeMobileSidebar(); window.dispatchEvent(new Event('rollcall-add-media')); }}>
		<span class="sidebar-icon" aria-hidden="true">+</span>
		<span class="sidebar-label">Add media</span>
	</button>

	<details class="system-status" data-state={statusState}>
		<summary title="Show system diagnostics"><span class="system-status-dot" aria-hidden="true"></span><span class="sidebar-label">System status</span><span class="sr-only">{statusState}</span></summary>
		<div class="status-bar">{statusText}</div>
	</details>
	<div class="sidebar-footer">
		<div class="sidebar-storage-row"><span class="sidebar-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="7" ry="2.5" /><path d="M5 6v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6M5 12v6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-6" /></svg></span><span class="sidebar-label">Media: {storage}</span></div>
		{#if authVia === 'token' || authVia === 'session'}
			<button type="button" class="sidebar-auth-action" onclick={signOut} disabled={signingOut} aria-label={authVia === 'token' ? 'Forget token' : 'Sign out'}><span class="sidebar-icon" aria-hidden="true">→</span><span class="sidebar-label">{authVia === 'token' ? 'Forget token' : 'Sign out'}</span></button>
		{/if}
		{#if authError}<span role="alert">{authError}</span>{/if}
	</div>
</nav>

{#if mobileOpen}
	<button class="sidebar-backdrop" type="button" aria-label="Close navigation" onclick={closeMobileSidebar}></button>
{/if}

<style>
	.sidebar-nav { min-height: 0; overflow-y: auto; }
	.sidebar-header, .sidebar-search-trigger, .sidebar-add-media, .system-status, .sidebar-footer { flex-shrink: 0; }
	.sidebar-add-media { text-decoration: none; }
</style>
