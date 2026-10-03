'use strict';

/* global reviewRefreshBtn, loadDuplicateSuggestions, refreshReviewUnknownPersons */

reviewRefreshBtn.addEventListener('click', () => {
  loadDuplicateSuggestions();
  refreshReviewUnknownPersons(true);
});

document.getElementById('review-show-all')?.addEventListener('click', () => {
  document.getElementById('review-person-filter').value = 'all';
  refreshReviewUnknownPersons(true);
});
