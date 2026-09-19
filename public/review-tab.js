'use strict';

/* global reviewRefreshBtn, loadDuplicateSuggestions, refreshUnknownPersons */

reviewRefreshBtn.addEventListener('click', () => {
  loadDuplicateSuggestions();
  refreshUnknownPersons(true);
});
