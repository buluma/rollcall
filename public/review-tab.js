'use strict';

/* global reviewRefreshBtn, loadDuplicateSuggestions, refreshReviewUnknownPersons */

reviewRefreshBtn.addEventListener('click', () => {
  loadDuplicateSuggestions();
  refreshReviewUnknownPersons(true);
});
