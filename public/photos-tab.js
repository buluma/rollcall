'use strict';

/* global mediaLoadMoreBtn, photoSearchInput, mediaSortSelect, mediaDensitySelect */
/* global mediaGrid, mediaSelectToggle, mediaBulkFavoriteBtn, mediaBulkDeleteBtn */
/* global refreshMedia, saveBrowseState, renderMedia, setMediaSelectMode */
/* global bulkFavoriteSelectedMedia, bulkDeleteSelectedMedia */
/* global photoSearchTerm: writable, photoSearchDebounce: writable */
/* global mediaSort: writable, mediaDensity: writable, mediaRowHeights: writable */
/* global mediaRowKeys: writable, mediaSelectMode */
/* exported photoSearchTerm, photoSearchDebounce, mediaSort, mediaRowHeights, mediaRowKeys */

mediaLoadMoreBtn.addEventListener('click', () => refreshMedia(false));

// The Load more button doubles as the infinite-scroll sentinel. It remains
// mounted while rendering changes only its hidden/disabled state.
const mediaLoadMoreObserver = new IntersectionObserver(
    (entries) => {
        if (entries[0].isIntersecting && !mediaLoadMoreBtn.hidden && !mediaLoadMoreBtn.disabled) {
            refreshMedia(false);
        }
    },
    { rootMargin: '400px' },
);
mediaLoadMoreObserver.observe(mediaLoadMoreBtn);

photoSearchInput.addEventListener('input', (e) => {
    photoSearchTerm = e.target.value;
    saveBrowseState();
    clearTimeout(photoSearchDebounce);
    photoSearchDebounce = setTimeout(() => refreshMedia(true), 300);
});
mediaSortSelect.addEventListener('change', () => {
    mediaSort = mediaSortSelect.value;
    saveBrowseState();
    refreshMedia(true);
});
mediaDensitySelect.addEventListener('change', () => {
    mediaDensity = mediaDensitySelect.value;
    mediaGrid.dataset.density = mediaDensity;
    mediaRowHeights = [];
    mediaRowKeys = [];
    saveBrowseState();
    renderMedia();
});
mediaSelectToggle.addEventListener('click', () => setMediaSelectMode(!mediaSelectMode));
mediaBulkFavoriteBtn.addEventListener('click', bulkFavoriteSelectedMedia);
mediaBulkDeleteBtn.addEventListener('click', bulkDeleteSelectedMedia);
