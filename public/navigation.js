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

// All review work shares one workspace; legacy unknown links still open it.
document.querySelectorAll('[data-review-queue]').forEach((button) => {
  button.addEventListener('click', () => window.setReviewQueue(button.dataset.reviewQueue));
});

// Library tools share a single expansion area, keeping media within reach.
const libraryPanels = [...document.querySelectorAll('.library-options > details')];
libraryPanels.forEach((panel) => {
  panel.addEventListener('toggle', () => {
    const content = document.getElementById(panel.dataset.panel);
    if (content) content.hidden = !panel.open;
    if (!panel.open) return;
    libraryPanels.forEach((other) => {
      if (other !== panel) {
        other.open = false;
        const otherContent = document.getElementById(other.dataset.panel);
        if (otherContent) otherContent.hidden = true;
      }
    });
  });
});

const peopleDisclosure = document.querySelector('.people-filters');
peopleDisclosure?.addEventListener('toggle', () => {
  document.getElementById('people-filter-panel').hidden = !peopleDisclosure.open;
});
