'use strict';

/* global searchInput, photoSearchInput, albumSearchInput, addMediaDialog */
/* global closeAddMediaDialog, isTypingTarget, activeTab */

const tabSearchInputs = {
  people: searchInput,
  photos: photoSearchInput,
  vault: photoSearchInput,
  albums: albumSearchInput,
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !addMediaDialog.hidden) {
    e.preventDefault();
    closeAddMediaDialog();
    return;
  }
  if (e.key !== '/' || isTypingTarget(document.activeElement)) return;
  const input = tabSearchInputs[activeTab];
  if (!input) return;
  e.preventDefault();
  input.focus();
});
