'use strict';

/* global sidebarItems, switchTab, closeMobileSidebarDrawer */
/* global searchInput, photoSearchInput, albumSearchInput, addMediaDialog */
/* global closeAddMediaDialog, isTypingTarget, activeTab */

sidebarItems.forEach((item) => {
    item.addEventListener('click', () => {
        switchTab(item.dataset.tab);
        // On mobile the sidebar is a drawer, not an in-flow column. Close it
        // after navigation so it does not cover the newly selected content.
        closeMobileSidebarDrawer();
    });
});

const tabSearchInputs = {
    people: searchInput,
    photos: photoSearchInput,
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
