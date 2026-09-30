'use strict';

/* global searchInput, hideSinglesCheckbox, favoritesOnlyCheckbox, personsSortSelect */
/* global personsDateFilterSelect */
/* global personsLoadMoreBtn, saveBrowseState, refreshPersons */
/* global searchTerm: writable, searchDebounce: writable */
/* exported searchTerm, searchDebounce */

// People-tab filtering and pagination stay together so app.js owns the
// shared data/rendering functions while this file owns the browser wiring.
searchInput.addEventListener('input', (e) => {
  searchTerm = e.target.value;
  saveBrowseState();
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => refreshPersons(true), 300);
});
hideSinglesCheckbox.addEventListener('change', () => {
  saveBrowseState();
  refreshPersons(true);
});
favoritesOnlyCheckbox.addEventListener('change', () => {
  saveBrowseState();
  refreshPersons(true);
});
personsSortSelect.addEventListener('change', () => {
  saveBrowseState();
  refreshPersons(true);
});
personsLoadMoreBtn.addEventListener('click', () => refreshPersons(false));

// The Load more button doubles as the sentinel for incremental paging.
const personsLoadMoreObserver = new IntersectionObserver(
  (entries) => {
    if (entries[0].isIntersecting && !personsLoadMoreBtn.hidden && !personsLoadMoreBtn.disabled) {
      refreshPersons(false);
    }
  },
  { rootMargin: '400px' },
);
personsLoadMoreObserver.observe(personsLoadMoreBtn);

personsDateFilterSelect.addEventListener('change', () => {
  saveBrowseState();
  refreshPersons(true);
});
