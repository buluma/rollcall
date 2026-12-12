<script>
	import { captionText, extractHashtags, formatDate, statEntries } from '#lib/media-format.js';
	import { personPathSegmentForHandle } from '#lib/person-lookup.js';

	// A media file's captured TikTok metadata: author, stats, caption, hashtags
	// and date, with the same markup and classes as legacy renderMediaCardMeta.
	// `onTagClick(tag)`, when given, makes hashtag chips buttons.
	/** @type {{file: import('#lib/rollcall-api.js').MediaFile, onTagClick?: ((tag: string) => unknown) | null}} */
	let { file, onTagClick = null } = $props();

	const author = $derived(file?.author && (file.author.name || file.author.handle) ? file.author : null);
	const handle = $derived(author?.handle || '');
	const stats = $derived(statEntries(file?.stats));
	const caption = $derived(captionText(file?.description));
	const tags = $derived(extractHashtags(file?.description));
	const dateLabel = $derived(formatDate(file?.createdAt));
	let personHref = $state('');

	// The author link opens TikTok until the handle resolves to a person.
	$effect(() => {
		const current = handle;
		personHref = '';
		if (!current) return;
		let live = true;
		void personPathSegmentForHandle(current).then((segment) => {
			if (live && segment) personHref = `/person/${encodeURIComponent(segment)}`;
		});
		return () => {
			live = false;
		};
	});

	const tiktokHref = (/** @type {string} */ value) => `https://www.tiktok.com/${value.startsWith('@') ? value : `@${value}`}`;
</script>

{#if author}
	<div class="media-author">
		{#if author.avatarUrl}<img class="media-author-avatar" src={author.avatarUrl} alt="" loading="lazy" />{/if}
		{#if handle}
			<!-- Opens in a new tab: these sit in scrolled grids whose position a
			     same-tab navigation would lose. stopPropagation keeps the card's own
			     click (opening the viewer) from firing too. -->
			<a href={personHref || tiktokHref(handle)} target="_blank" rel="noopener noreferrer" title={[author.name, handle].filter(Boolean).join(' · ')} onclick={(event) => event.stopPropagation()}>{handle}</a>
		{:else}
			<span title={author.name}>{author.name}</span>
		{/if}
	</div>
{/if}
{#if stats.length}<div class="media-stats">{stats.map(([icon, label]) => `${icon} ${label}`).join('  ')}</div>{/if}
{#if caption}<div class="media-description" title={file.description}>{caption}</div>{/if}
{#if tags.length}
	<div class="media-tags">
		{#each tags as tag (tag)}
			{#if onTagClick}
				<button type="button" class="tag-chip" title={tag} onclick={(event) => { event.stopPropagation(); onTagClick(tag); }}>{tag}</button>
			{:else}
				<span class="tag-chip" title={tag}>{tag}</span>
			{/if}
		{/each}
	</div>
{/if}
{#if dateLabel}<div class="media-date">{dateLabel}</div>{/if}
