<script>
	import { onMount } from 'svelte';
	import { page } from '$app/state';

	const groups = [
		{
			label: 'Browse',
			items: [
				{ label: 'People', tab: 'people', icon: 'people' },
				{ label: 'Library', tab: 'photos', icon: 'photos' },
				{ label: 'Vault', tab: 'vault', icon: 'vault' },
				{ label: 'Albums', tab: 'albums', icon: 'albums' },
				{ label: 'Favorites', tab: 'favorites', icon: 'favorites' },
				{ label: 'Slideshow', tab: 'overview', icon: 'slideshow' }
			]
		},
		{
			label: 'Review',
			items: [
				{ label: 'Review', tab: 'review', icon: 'review' },
				{ label: 'Duplicates', tab: 'duplicates', icon: 'duplicates' }
			]
		},
		{
			label: 'Manage',
			items: [
				{ label: 'Following', tab: 'following', icon: 'following' },
				{ label: 'Maintenance', tab: 'maintenance', icon: 'maintenance' }
			]
		}
	];

	let collapsed = $state(false);
	let mobile = $state(false);
	let mobileOpen = $state(false);
	let reviewCount = $state(0);

	/** @param {{tab: string}} item */
	function itemHref(item) {
		if (item.tab === 'people') return '/';
		if (item.tab === 'photos') return '/library';
		if (item.tab === 'vault') return '/vault';
		if (item.tab === 'review') return '/review';
		if (item.tab === 'duplicates') return '/duplicates';
		if (item.tab === 'overview') return '/overview';
		if (item.tab === 'albums') return '/albums';
		if (item.tab === 'favorites') return '/favorites';
		return `/index.html?tab=${item.tab}`;
	}

	/** @param {{tab: string}} item */
	function itemIsActive(item) {
		const pathname = page.url.pathname;
		if (item.tab === 'people') return pathname === '/' || pathname.startsWith('/person/');
		if (item.tab === 'photos') return pathname === '/library';
		if (item.tab === 'vault') return pathname === '/vault';
		if (item.tab === 'review') return pathname === '/review';
		if (item.tab === 'duplicates') return pathname === '/duplicates';
		if (item.tab === 'overview') return pathname === '/overview';
		if (item.tab === 'albums') return pathname === '/albums';
		return item.tab === 'favorites' && pathname === '/favorites';
	}

	/** @param {{tab: string}} item */
	function itemRequiresReload(item) {
		return !['people', 'photos', 'vault', 'albums', 'favorites', 'review', 'duplicates', 'overview'].includes(item.tab);
	}

	onMount(() => {
		const mediaQuery = window.matchMedia('(max-width: 768px)');
		const syncViewport = () => {
			mobile = mediaQuery.matches;
			if (mobile) {
				collapsed = false;
			} else {
				mobileOpen = false;
				try {
					collapsed = localStorage.getItem('sidebarCollapsed') === 'true';
				} catch {
					collapsed = false;
				}
			}
		};
		const loadReviewCount = async () => {
			try {
				const response = await fetch('/api/sidebar-counts', { credentials: 'same-origin' });
				if (response.status === 401) {
					reviewCount = 0;
					window.dispatchEvent(new Event('rollcall-auth-lost'));
					return;
				}
				if (!response.ok) return;
				const counts = await response.json();
				reviewCount = ['unknown', 'review', 'inbox'].reduce(
					(total, key) => total + (Number.isFinite(counts[key]) ? counts[key] : 0),
					0
				);
			} catch {
				reviewCount = 0;
			}
		};

		syncViewport();
		mediaQuery.addEventListener('change', syncViewport);
		window.addEventListener('inbox-reviewed', loadReviewCount);
		loadReviewCount();
		return () => { mediaQuery.removeEventListener('change', syncViewport); window.removeEventListener('inbox-reviewed', loadReviewCount); };
	});

	function toggleSidebar() {
		if (mobile) {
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

	function focusPeopleSearch() {
		const searchId =
			['/library', '/vault'].includes(page.url.pathname)
				? 'photo-search'
				: page.url.pathname === '/albums'
					? 'album-search'
				: page.url.pathname === '/favorites'
					? 'fav-person-filter'
					: 'search';
		document.getElementById(searchId)?.focus();
	}

	let searchTriggerLabel = $derived(
		['/library', '/vault'].includes(page.url.pathname)
			? 'Search media…'
			: page.url.pathname === '/albums'
				? 'Search albums…'
			: page.url.pathname === '/favorites'
				? 'Filter favorites…'
				: 'Search people…'
	);
</script>

<nav
	class="sidebar"
	class:collapsed
	class:mobile-open={mobileOpen}
	id="sidebar"
	aria-label="Main navigation"
>
	<div class="sidebar-header">
		<h1>Rollcall</h1>
		<button
			type="button"
			class="sidebar-toggle"
			id="sidebar-toggle"
			aria-label={mobile ? (mobileOpen ? 'Close navigation' : 'Open navigation') : 'Toggle navigation'}
			aria-expanded={mobile ? mobileOpen : !collapsed}
			onclick={toggleSidebar}
		>
			{mobile ? (mobileOpen ? '×' : '☰') : collapsed ? '▶' : '◀'}
		</button>
	</div>

	<button type="button" class="sidebar-search-trigger" onclick={focusPeopleSearch}>
		<span class="sidebar-icon" aria-hidden="true">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
				<circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
			</svg>
		</span>
		{searchTriggerLabel} <kbd>⌘K</kbd>
	</button>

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

	<a class="sidebar-add-media" href="/index.html?tab=photos&addMedia=1" data-sveltekit-reload onclick={closeMobileSidebar}>
		<span class="sidebar-icon" aria-hidden="true">+</span>
		<span class="sidebar-label">Add media</span>
	</a>

	<a class="sidebar-status-link" href="/index.html?tab=maintenance" data-sveltekit-reload onclick={closeMobileSidebar}>
		<span class="system-status-dot" aria-hidden="true"></span>
		<span class="sidebar-label">System status</span>
	</a>
</nav>

{#if mobileOpen}
	<button class="sidebar-backdrop" type="button" aria-label="Close navigation" onclick={closeMobileSidebar}></button>
{/if}

<style>
	.sidebar-status-link {
		display: flex;
		align-items: center;
		gap: 9px;
		min-height: var(--control-size);
		margin: 0 8px 8px;
		padding: 7px 12px;
		border-radius: 8px;
		color: var(--muted);
		font-size: 10px;
		text-decoration: none;
	}

	.sidebar-status-link:hover {
		background: var(--bg);
		color: var(--text);
	}

	.sidebar.collapsed .sidebar-status-link {
		justify-content: center;
		padding-inline: 0;
	}

	.sidebar-status-link .system-status-dot {
		flex: 0 0 auto;
	}
</style>
