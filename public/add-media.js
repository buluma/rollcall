'use strict';

/* global scanBtn, addMediaBtn, addMediaCloseBtn, addMediaDialog */
/* global downloadBtn, downloadUrlInput, downloadProfileBtn, downloadHistoryToggle */
/* global downloadProfileUsernameInput, startScan, openAddMediaDialog, closeAddMediaDialog */
/* global trapAddMediaDialogFocus, startDownload, startProfileDownload, toggleDownloadHistory */
/* global mediaUploadBtn, uploadMedia */
/* global vaultTrashToggle, toggleVaultTrash */
/* global closeMobileSidebarDrawer */

scanBtn.addEventListener('click', startScan);
addMediaBtn.addEventListener('click', () => {
  closeMobileSidebarDrawer();
  openAddMediaDialog();
});
addMediaCloseBtn.addEventListener('click', closeAddMediaDialog);
addMediaDialog.addEventListener('click', (e) => {
  if (e.target === addMediaDialog) closeAddMediaDialog();
});
addMediaDialog.addEventListener('keydown', trapAddMediaDialogFocus);
downloadBtn.addEventListener('click', startDownload);
downloadUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startDownload();
});
downloadProfileBtn.addEventListener('click', startProfileDownload);
downloadHistoryToggle.addEventListener('click', toggleDownloadHistory);
downloadProfileUsernameInput.addEventListener('keydown', (e) => {
  // A disabled button ignores clicks natively, but Enter here calls the
  // handler directly and would otherwise bypass the in-progress guard.
  if (e.key === 'Enter' && !downloadProfileBtn.disabled) startProfileDownload();
});
mediaUploadBtn.addEventListener('click', uploadMedia);
if (vaultTrashToggle) vaultTrashToggle.addEventListener('click', toggleVaultTrash);
