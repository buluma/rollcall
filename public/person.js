'use strict';
/* global confirmPersonMerge */
/* global readBrowseContext, writeBrowseContext, renderGridSkeleton */

const titleEl = document.getElementById('person-title');
const metaEl = document.getElementById('person-meta');
const titleSepEl = document.getElementById('title-sep');
const errorEl = document.getElementById('person-error');
const tagListEl = document.getElementById('person-tag-list');
const tagFilterEl = document.getElementById('person-tag-filter');
const gridEl = document.getElementById('person-media-grid');
const mediaViewSelect = document.getElementById('person-media-view');
const mediaSortSelect = document.getElementById('person-media-sort');
const typeFilterSelect = document.getElementById('person-type-filter');
const mediaDensitySelect = document.getElementById('person-media-density');
const backLink = document.getElementById('person-back-link');
const emptyStateEl = document.getElementById('person-empty-state');
const facesToggleEl = document.getElementById('person-faces-toggle');
const facesGridEl = document.getElementById('person-faces-grid');
const tiktokProfileEl = document.getElementById('person-tiktok-profile');
const renameBtn = document.getElementById('person-rename-btn');
const renameRowEl = document.getElementById('person-rename-row');
const renameInput = document.getElementById('person-rename-input');
const renameSaveBtn = document.getElementById('person-rename-save');
const renameCancelBtn = document.getElementById('person-rename-cancel');
const autonameBtn = document.getElementById('person-autoname-btn');
const downloadProfileBtn = document.getElementById('person-download-profile-btn');
const personFavoriteBtn = document.getElementById('person-favorite-btn');
const downloadProfileStatusEl = document.getElementById('person-download-profile-status');
const selectToggleBtn = document.getElementById('person-select-toggle');
const selectAllBtn = document.getElementById('person-select-all');
const bulkBarEl = document.getElementById('person-bulk-bar');
const bulkCountEl = document.getElementById('person-bulk-count');
const bulkFavoriteBtn = document.getElementById('person-bulk-favorite');
const bulkDeleteBtn = document.getElementById('person-bulk-delete');
const prevPersonBtn = document.getElementById('person-prev-btn');
const nextPersonBtn = document.getElementById('person-next-btn');
const mergeInput = document.getElementById('person-merge-input');
const facesPendingBarEl = document.getElementById('person-faces-pending-bar');
const facesPendingCountEl = document.getElementById('person-faces-pending-count');
const facesConfirmRejectBtn = document.getElementById('person-faces-confirm-reject');
const facesCancelRejectBtn = document.getElementById('person-faces-cancel-reject');

// GET /persons/:id paginates its files (server default 60/page, see
// faceRoutes.js's parsePageParams) — this page has no "load more" of its
// own (unlike index.html's grids), so a person with more files than one
// page silently lost everything past it. fetchAllPersonFiles() below loops
// pages until it actually has everything, same pattern as app.js's
// loadOverviewMedia().
const PERSON_FILES_PAGE_SIZE = 200; // matches MAX_PAGE_SIZE — most persons fit in one request

let currentFiles = [];
let currentTags = [];
let currentFaces = [];
let currentPersonName = null; // plain text, independent of titleEl (which may hold a TikTok link)
let currentPersonHandle = null; // @handle from this person's own media — "Rename" and "Download Profile" both key off it
let currentPersonId = null; // excluded from the face-review "Move to…" picker
let allPersonNames = []; // for the face-review "Move to…" picker — {id, name}
let tagFilter = null;
let tagsExpanded = false; // collapsed to TAG_COLLAPSE_LIMIT until toggled
let facesExpanded = false; // face-review grid starts collapsed — a moderation tool, not the main view
let faceCardEls = []; // parallel to currentFaces, rebuilt each renderFaces() — keyboard nav below indexes into it
let focusedFaceIndex = -1; // which card j/k/x/m act on; -1 while collapsed or empty
let pendingRejectIds = new Set(); // queued by the x key, cleared on confirm/cancel/collapse — see renderPendingRejectBar
let favoriteUrls = new Set();
let selectMode = false; // mirrors app.js's Library tab select mode, scoped to this person's own grid
let selectedUrls = new Set();
let mediaSort = 'date-desc';
let typeFilter = null;
let mediaDensity = 'standard';
let mediaView = 'grid';
let groupPosts = true;
const expandedPosts = new Set();
const groupPostsInput = document.getElementById('person-group-posts');
const galleryCountEl = document.getElementById('person-gallery-count');

function restorePersonBrowseState() {
  const state = readBrowseContext();
  const requestedId = new URLSearchParams(window.location.search).get('id');
  tagFilter =
    state.personId === requestedId && typeof state.personTagFilter === 'string'
      ? state.personTagFilter
      : null;
  mediaSort = ['date-desc', 'date-asc', 'name'].includes(state.personMediaSort)
    ? state.personMediaSort
    : 'date-desc';
  typeFilter = ['image', 'video'].includes(state.personTypeFilter) ? state.personTypeFilter : null;
  mediaDensity = ['compact', 'standard', 'comfortable'].includes(state.personMediaDensity)
    ? state.personMediaDensity
    : 'standard';
  groupPosts = state.personGroupPosts !== false;
  groupPostsInput.checked = groupPosts;
  mediaSortSelect.value = mediaSort;
  typeFilterSelect.value = typeFilter || '';
  mediaDensitySelect.value = mediaDensity;
  mediaView = ['timeline', 'grid'].includes(state.personMediaView) ? state.personMediaView : 'grid';
  mediaViewSelect.value = mediaView;
  gridEl.dataset.density = mediaDensity;
  backLink.href = '/?restore=1';
}

function savePersonBrowseState() {
  writeBrowseContext({
    personId: currentPersonId || new URLSearchParams(window.location.search).get('id'),
    personTagFilter: tagFilter,
    personMediaSort: mediaSort,
    personTypeFilter: typeFilter,
    personMediaDensity: mediaDensity,
    personMediaView: mediaView,
    personGroupPosts: groupPosts,
  });
}

async function loadPersonNames() {
  try {
    const data = await fetchJson('/api/media/persons-names');
    allPersonNames = data.persons || [];
  } catch {
    allPersonNames = [];
  }
}

// Prev/next among allPersonNames — the same id+name order the merge and
// "Move to…" pickers already load (see loadPersonNames above), not
// whatever search/filter/sort the People grid happened to have when this
// page was opened from it. Good enough to browse the library without a
// round trip through the grid; it just isn't guaranteed to match the
// order that got you here.
function wirePersonNav() {
  const storedOrder = readBrowseContext().personOrder;
  const byId = new Map(allPersonNames.map((person) => [person.id, person]));
  const orderedPeople =
    Array.isArray(storedOrder) && storedOrder.includes(currentPersonId)
      ? storedOrder.map((id) => byId.get(id)).filter(Boolean)
      : allPersonNames;
  const index = orderedPeople.findIndex((p) => p.id === currentPersonId);
  const hasPrev = index > 0;
  const hasNext = index >= 0 && index < orderedPeople.length - 1;
  prevPersonBtn.hidden = orderedPeople.length < 2;
  nextPersonBtn.hidden = orderedPeople.length < 2;
  prevPersonBtn.disabled = !hasPrev;
  nextPersonBtn.disabled = !hasNext;
  prevPersonBtn.onclick = hasPrev
    ? () => {
        window.location.href = `/person.html?id=${encodeURIComponent(orderedPeople[index - 1].id)}`;
      }
    : null;
  nextPersonBtn.onclick = hasNext
    ? () => {
        window.location.href = `/person.html?id=${encodeURIComponent(orderedPeople[index + 1].id)}`;
      }
    : null;
}

// Header "Merge into…" — same shape as app.js's per-card merge input and
// this page's own buildMoveDatalist below (searchable text input backed
// by a shared datalist, not a <select>, since a library can hold hundreds
// of persons). Unlike the People grid, merging here has somewhere to send
// the user afterward: their own page is gone once merged, so
// mergeCurrentPerson() below redirects to the target instead of just
// refreshing in place.
const HEADER_MERGE_DATALIST_ID = 'person-merge-options';
let headerMergeNameToId = new Map();

function buildHeaderMergeDatalist() {
  const otherPersons = allPersonNames.filter((p) => p.id !== currentPersonId);
  // Left visible-but-disabled (with a reason in the tooltip) rather than
  // hidden outright — a control that vanishes with no explanation reads as
  // broken, not as "there's nothing to merge into yet".
  mergeInput.disabled = otherPersons.length === 0;
  mergeInput.title =
    otherPersons.length === 0
      ? 'No other people to merge into yet'
      : 'Merge this person into another person';
  if (otherPersons.length === 0) return;

  const seenNames = new Set();
  const dupNames = new Set();
  for (const other of otherPersons) {
    const name = other.name || other.id;
    if (seenNames.has(name)) dupNames.add(name);
    seenNames.add(name);
  }

  let datalist = document.getElementById(HEADER_MERGE_DATALIST_ID);
  if (!datalist) {
    datalist = document.createElement('datalist');
    datalist.id = HEADER_MERGE_DATALIST_ID;
    document.body.appendChild(datalist);
  }
  datalist.innerHTML = '';
  headerMergeNameToId = new Map();
  for (const other of otherPersons) {
    const name = other.name || other.id;
    let label = dupNames.has(name) ? `${name} (${other.id.slice(-6)})` : name;
    // A free-text person name can coincidentally match one of these
    // generated labels — a single bump isn't guaranteed unique either, so
    // keep going (extra "id" repeats can't collide with each other, they
    // only get longer) until it actually is.
    while (headerMergeNameToId.has(label)) label = `${label} (${other.id})`;
    headerMergeNameToId.set(label, other.id);
    const opt = document.createElement('option');
    opt.value = label;
    datalist.appendChild(opt);
  }
}

async function mergeCurrentPerson(targetId) {
  if (!(await confirmPersonMerge([currentPersonId], targetId))) {
    mergeInput.value = '';
    return;
  }
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(currentPersonId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mergeInto: targetId }),
    });
    window.location.href = `/person.html?id=${encodeURIComponent(targetId)}`;
  } catch (err) {
    showToast(`Merge failed: ${err.message}`, 'error');
    mergeInput.value = '';
  }
}

mergeInput.addEventListener('change', () => {
  const targetId = headerMergeNameToId.get(mergeInput.value);
  if (targetId && targetId !== currentPersonId) mergeCurrentPerson(targetId);
  else mergeInput.value = '';
});

// Bumped on every loadPerson() call; a response only gets to commit
// currentFiles/currentTags/the rendered page if it's still the most
// recently issued request — otherwise two tag clicks in quick succession
// (or a delete racing a filter change) could let an older, slower
// response land after a newer one already did.
let loadPersonRequestId = 0;

// Filtering by tag is server-side (see loadPerson) — the person's media
// can be paginated, so a client-side filter over just the loaded page
// would silently miss matches on later pages.
function setTagFilter(tag) {
  tagFilter = tag;
  savePersonBrowseState();
  loadPerson();
}

async function loadFavorites() {
  try {
    const data = await fetchJson('/api/media/favorites');
    favoriteUrls = new Set(data.favorites || []);
  } catch {
    favoriteUrls = new Set();
  }
}

// Passed to openLightbox()'s options.favorite (see lightbox.js). toggleFav()
// here takes a file object (it only ever reads file.url, but keeps the
// same shape as app.js's per-card handler) — wrapped since the lightbox
// only knows the url.
const lightboxFavoriteOptions = {
  isFavorite: (url) => favoriteUrls.has(url),
  onToggleFavorite: (url) => toggleFav({ url }),
};

async function toggleFav(file) {
  const url = file.url;
  try {
    const data = await fetchJson('/api/media/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (data.favorited) {
      favoriteUrls.add(url);
    } else {
      favoriteUrls.delete(url);
    }
  } catch (err) {
    showToast(`Favorite toggle failed: ${err.message}`, 'error');
  }
}

function renderTagFilterBar() {
  tagFilterEl.innerHTML = '';
  tagFilterEl.hidden = !tagFilter;
  if (!tagFilter) return;

  const label = document.createElement('span');
  label.textContent = `Filtering by ${tagFilter}`;
  tagFilterEl.appendChild(label);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.textContent = 'Clear';
  clearBtn.onclick = () => setTagFilter(null);
  tagFilterEl.appendChild(clearBtn);
}

// A prolific account's captions can produce hundreds of distinct hashtags
// (currentTags is already sorted by count desc — see collectTagCounts) —
// rendering every one turns this bar into a wall of one-off tags. Collapse
// past TAG_COLLAPSE_LIMIT behind a toggle instead; the currently active
// filter tag is always kept visible even while collapsed, so clearing it
// via the tag-filter bar's own "Clear" isn't the only way back.
const TAG_COLLAPSE_LIMIT = 4;

// All hashtags used anywhere in this person's captions, each a clickable
// chip (server-aggregated across every file of theirs, not just the
// current page — see the `tags` field on GET /persons/:id).
function renderTagListBar() {
  tagListEl.innerHTML = '';
  tagListEl.hidden = currentTags.length === 0;

  const collapsible = !tagsExpanded && currentTags.length > TAG_COLLAPSE_LIMIT;
  const visible = collapsible
    ? currentTags
        .slice(0, TAG_COLLAPSE_LIMIT)
        .concat(
          tagFilter && !currentTags.slice(0, TAG_COLLAPSE_LIMIT).some((t) => t.tag === tagFilter)
            ? currentTags.filter((t) => t.tag === tagFilter)
            : [],
        )
    : currentTags;

  for (const { tag, count } of visible) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip' + (tag === tagFilter ? ' active' : '');
    chip.textContent = `${tag} (${count})`;
    chip.title = `${tag} (${count})`; // full text on hover — .tag-chip truncates long tags
    chip.onclick = () => setTagFilter(tag === tagFilter ? null : tag);
    tagListEl.appendChild(chip);
  }

  if (currentTags.length > TAG_COLLAPSE_LIMIT) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tag-list-toggle';
    toggle.textContent = tagsExpanded ? 'Show fewer tags' : `Show all ${currentTags.length} tags`;
    toggle.setAttribute('aria-expanded', String(tagsExpanded));
    toggle.onclick = () => {
      tagsExpanded = !tagsExpanded;
      renderTagListBar();
    };
    tagListEl.appendChild(toggle);
  }
}

// Face review — each of this person's individual face detections (not
// just the one aggregate faceUrl shown up top), with a way to reject a
// false-positive/wrong-crop detection. Collapsed by default (a moderation
// tool, not what most visits to this page are for) behind a toggle that
// doubles as the count. Rejecting a face is durable (see rejectFace() in
// faceIndexer.js) — reassigning a face to a *different* person isn't
// offered here yet, since nothing in the clustering pipeline would keep
// that reassignment from getting silently undone by the next "Scan &
// index media" rescan (rebuildPersons reclusters every face from its
// embedding every time, with no concept yet of a manual pin).
function renderFacesToggle() {
  facesToggleEl.hidden = currentFaces.length === 0;
  facesToggleEl.textContent = facesExpanded
    ? 'Hide faces'
    : `Review ${currentFaces.length} detected face${currentFaces.length === 1 ? '' : 's'}`;
}

// One shared <datalist> of "move to" candidates for every face card on the
// page — a library can hold hundreds of persons (a plain <select> with
// hundreds of <option>s is unusable, see the screenshot that prompted
// this), so each card gets a searchable text input instead, all backed by
// this single list. Rebuilt fresh each renderFaces() call since
// allPersonNames/currentPersonId can change between calls.
const MOVE_DATALIST_ID = 'person-move-options';
let moveNameToId = new Map();

function buildMoveDatalist() {
  const otherPersons = allPersonNames.filter((other) => other.id !== currentPersonId);
  const seenNames = new Set();
  const dupNames = new Set();
  for (const other of otherPersons) {
    const name = other.name || other.id;
    if (seenNames.has(name)) dupNames.add(name);
    seenNames.add(name);
  }

  let datalist = document.getElementById(MOVE_DATALIST_ID);
  if (!datalist) {
    datalist = document.createElement('datalist');
    datalist.id = MOVE_DATALIST_ID;
    document.body.appendChild(datalist);
  }
  datalist.innerHTML = '';
  moveNameToId = new Map();
  for (const other of otherPersons) {
    const name = other.name || other.id;
    // Two persons can share a display name (both unrenamed, or coincidence)
    // — disambiguate those specific ones with a short id suffix so picking
    // one doesn't silently resolve to whichever happened to be inserted
    // last into the map. The short suffix itself isn't guaranteed unique
    // (ids share a 6-char random tail from newId() often enough to matter
    // at hundreds of persons) — fall back to the full id, which is, on the
    // rare label it still collides with.
    let label = dupNames.has(name) ? `${name} (${other.id.slice(-6)})` : name;
    // A single bump isn't guaranteed unique either (a free-text person name
    // can coincidentally match one) — keep going until it actually is, same
    // fix as buildHeaderMergeDatalist's own version of this loop.
    while (moveNameToId.has(label)) label = `${label} (${other.id})`;
    moveNameToId.set(label, other.id);
    const opt = document.createElement('option');
    opt.value = label;
    datalist.appendChild(opt);
  }
  return otherPersons.length > 0;
}

function renderFaces() {
  renderFacesToggle();
  document.getElementById('person-confidence-help').hidden = currentFaces.length === 0;
  facesGridEl.hidden = !facesExpanded || currentFaces.length === 0;
  facesGridEl.innerHTML = '';
  faceCardEls = [];
  const hasMoveTargets = buildMoveDatalist();
  currentFaces.forEach((face, index) => {
    const card = document.createElement('div');
    card.className = 'face-review-card';
    card.classList.toggle('is-focused', index === focusedFaceIndex);
    card.classList.toggle('is-pending-reject', pendingRejectIds.has(face.id));
    faceCardEls.push(card);

    const img = document.createElement('img');
    img.src = face.cropUrl;
    img.alt = '';
    img.loading = 'lazy';
    card.appendChild(img);

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'face-reject-btn';
    rejectBtn.title = 'Not this person — remove this face detection';
    rejectBtn.textContent = '×';
    rejectBtn.addEventListener('click', () => rejectFaceDetection(face.id));
    card.appendChild(rejectBtn);

    // "Move to…" — durable (see reassignFace/pinnedPersonId in
    // faceIndexer.js), unlike a plain drag-and-drop would be against this
    // app's clustering. A searchable text input (backed by the shared
    // datalist built above), not a <select> — a library can hold hundreds
    // of persons, which makes a flat dropdown of every one of them
    // unusable. Skipped entirely when there's nobody else to move to.
    if (hasMoveTargets) {
      const moveInput = document.createElement('input');
      moveInput.type = 'text';
      moveInput.className = 'face-move-input';
      moveInput.placeholder = 'Move to…';
      moveInput.setAttribute('list', MOVE_DATALIST_ID);
      moveInput.setAttribute('aria-label', 'Move this face to a different person');
      // Fires on a datalist pick and on blur-after-typing-an-exact-match —
      // only actually moves the face once the typed text resolves to a
      // real person, so mid-typing keystrokes never trigger it.
      moveInput.addEventListener('change', () => {
        const targetId = moveNameToId.get(moveInput.value);
        if (targetId) reassignFaceDetection(face.id, targetId);
        else moveInput.value = '';
      });
      card.appendChild(moveInput);
      card.moveInputEl = moveInput; // the m key below focuses whichever card is currently focused
    }

    if (face.pinned) {
      const unpinBtn = document.createElement('button');
      unpinBtn.type = 'button';
      unpinBtn.className = 'face-unpin-btn';
      unpinBtn.title =
        'Let clustering decide again on the next scan, instead of keeping this manual move';
      unpinBtn.textContent = 'Unpin';
      unpinBtn.addEventListener('click', () => unpinFaceDetection(face.id));
      card.appendChild(unpinBtn);
    }

    // "Set as cover" — overrides rebuildPersons()'s auto-picked faceUrl
    // (see setFaceCover/pinnedCoverFaceId in faceIndexer.js). Toggle, not
    // set-only: clicking it again on the current cover clears the override.
    card.classList.toggle('is-cover', Boolean(face.isCover));
    const coverBtn = document.createElement('button');
    coverBtn.type = 'button';
    coverBtn.className = 'face-cover-btn';
    coverBtn.title = face.isCover
      ? 'This is the current cover photo — click to revert to the auto-pick'
      : "Set as this person's cover photo";
    coverBtn.textContent = face.isCover ? '★ Cover' : '☆ Set as cover';
    coverBtn.addEventListener('click', () => setFaceCoverDetection(face.id));
    card.appendChild(coverBtn);

    facesGridEl.appendChild(card);
  });
  renderPendingRejectBar();
}

// j/k (or ←/→) step focusedFaceIndex; scrollIntoView so a large grid keeps
// the focused card on screen instead of leaving it to wander off past the
// fold. Doesn't touch pendingRejectIds — moving focus is just looking
// around, x is what actually queues a card.
function moveFaceFocus(delta) {
  if (faceCardEls.length === 0) return;
  focusedFaceIndex = Math.max(0, Math.min(faceCardEls.length - 1, focusedFaceIndex + delta));
  renderFaces();
  faceCardEls[focusedFaceIndex]?.scrollIntoView({
    block: 'nearest',
    behavior: 'smooth',
  });
}

// x toggles the focused face in/out of the pending-reject set — nothing is
// actually deleted (and no confirm() dialog) until confirmPendingRejects()
// below fires, once, for the whole batch.
function toggleFocusedFacePending() {
  const face = currentFaces[focusedFaceIndex];
  if (!face) return;
  if (pendingRejectIds.has(face.id)) pendingRejectIds.delete(face.id);
  else pendingRejectIds.add(face.id);
  renderFaces();
}

function renderPendingRejectBar() {
  const count = pendingRejectIds.size;
  facesPendingBarEl.hidden = count === 0;
  facesPendingCountEl.textContent = `${count} face${count === 1 ? '' : 's'} marked for removal`;
}

// Guards against a second Enter/click firing a new batch while one is
// still in flight (e.g. holding Enter, or a slow request racing a second
// press) — both would otherwise send overlapping DELETEs for the same ids.
let rejectBatchInFlight = false;

async function confirmPendingRejects() {
  if (rejectBatchInFlight) return;
  const ids = Array.from(pendingRejectIds);
  if (ids.length === 0) return;
  if (
    !window.confirm(
      `Remove ${ids.length} face detection${ids.length === 1 ? '' : 's'}? This cannot be undone (they won't come back on a rescan).`,
    )
  )
    return;
  rejectBatchInFlight = true;
  facesConfirmRejectBtn.disabled = true;
  try {
    // Same DELETE /faces/:id as a single rejectFaceDetection() call, just
    // fired for every queued id at once instead of one confirm() apiece.
    // allSettled, not all — one bad id (already gone, network blip) must
    // not stop the rest from actually being removed, and whichever did
    // succeed need to drop out of pendingRejectIds either way instead of
    // being silently retried against a face that's already gone.
    const results = await Promise.allSettled(
      ids.map((id) =>
        fetchJson(`/api/media/faces/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        }),
      ),
    );
    const failed = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') pendingRejectIds.delete(ids[i]);
      else failed.push(ids[i]);
    });
    // Rejecting every one of a person's faces deletes the person too —
    // loadPerson() already handles that as a 404, same as a single reject.
    // Reload whenever at least one DELETE landed, so the grid reflects
    // what actually happened server-side even on a partial failure. This
    // wipes pendingRejectIds too (loadPerson() always clears it), so the
    // still-failed ones get re-armed below rather than silently dropped.
    if (failed.length < ids.length) await loadPerson();
    if (failed.length > 0) {
      for (const id of failed) pendingRejectIds.add(id);
      showToast(
        `Could not remove ${failed.length} face detection${failed.length === 1 ? '' : 's'} — still marked for removal, try again.`,
        'error',
      );
      renderFaces();
    }
  } finally {
    rejectBatchInFlight = false;
    facesConfirmRejectBtn.disabled = false;
  }
}

function cancelPendingRejects() {
  pendingRejectIds.clear();
  renderFaces();
}

async function rejectFaceDetection(faceId) {
  if (
    !window.confirm(
      "Remove this face detection? This cannot be undone (it won't come back on a rescan).",
    )
  )
    return;
  try {
    await fetchJson(`/api/media/faces/${encodeURIComponent(faceId)}`, {
      method: 'DELETE',
    });
    // Rejecting a person's last face deletes the person too — loadPerson()
    // already handles that as a 404 ("Could not load person"), same as
    // deleting their last media file does.
    await loadPerson();
  } catch (err) {
    showToast(`Could not remove face: ${err.message}`, 'error');
  }
}

async function reassignFaceDetection(faceId, targetPersonId) {
  try {
    await fetchJson(`/api/media/faces/${encodeURIComponent(faceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ personId: targetPersonId }),
    });
    // Moving a person's last face away deletes that (now-empty) person —
    // loadPerson() already handles that as a 404, same as reject/delete.
    await loadPerson();
  } catch (err) {
    showToast(`Could not move face: ${err.message}`, 'error');
  }
}

async function unpinFaceDetection(faceId) {
  try {
    await fetchJson(`/api/media/faces/${encodeURIComponent(faceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unpin: true }),
    });
    await loadPerson();
  } catch (err) {
    showToast(`Could not unpin face: ${err.message}`, 'error');
  }
}

// Reloads the whole person on success — the card grid's own cover thumbnail
// (person.faceUrl, rendered elsewhere via person-title/media grid) changes
// along with this face's own isCover flag, same as reject/move/unpin above.
async function setFaceCoverDetection(faceId) {
  try {
    await fetchJson(`/api/media/faces/${encodeURIComponent(faceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setCover: true }),
    });
    await loadPerson();
  } catch (err) {
    showToast(`Could not set cover photo: ${err.message}`, 'error');
  }
}

facesToggleEl.addEventListener('click', () => {
  facesExpanded = !facesExpanded;
  // Entering review mode starts focus on the first face (so j/k/x/m work
  // immediately); leaving it drops any unconfirmed pending-reject picks
  // rather than leaving them queued somewhere the user can no longer see.
  focusedFaceIndex = facesExpanded && currentFaces.length > 0 ? 0 : -1;
  if (!facesExpanded) pendingRejectIds.clear();
  renderFaces();
});

facesConfirmRejectBtn.addEventListener('click', confirmPendingRejects);
facesCancelRejectBtn.addEventListener('click', cancelPendingRejects);

function renderGrid() {
  gridEl.innerHTML = '';
  gridEl.setAttribute('aria-busy', 'false');
  const visibleFiles = typeFilter
    ? currentFiles.filter((file) => file.type === typeFilter)
    : currentFiles;
  emptyStateEl.hidden = visibleFiles.length > 0;
  emptyStateEl.textContent = tagFilter
    ? `No media matches ${tagFilter}.`
    : typeFilter
      ? 'No media matches the selected type filter.'
      : 'No media found for this person.';
  const posts = new Map();
  for (const file of visibleFiles) {
    const key = personPostKey(file);
    if (!posts.has(key)) posts.set(key, []);
    posts.get(key).push(file);
  }
  galleryCountEl.textContent = `${visibleFiles.length} media · ${posts.size} ${posts.size === 1 ? 'post' : 'posts'}`;
  // Prune against the complete loaded collection, not a temporary type filter.
  const allPosts = new Map();
  for (const file of currentFiles) {
    const key = personPostKey(file);
    allPosts.set(key, (allPosts.get(key) || 0) + 1);
  }
  for (const key of expandedPosts) {
    if ((allPosts.get(key) || 0) < 2) expandedPosts.delete(key);
  }
  const entries = groupPosts
    ? Array.from(posts.entries())
    : visibleFiles.map((file) => [personPostKey(file), [file]]);
  const stackToggles = new Map();
  let previousMonth = null;
  for (const [key, files] of entries) {
    const stacked = groupPosts && files.length > 1;
    const displayed = stacked && !expandedPosts.has(key) ? files.slice(0, 1) : files;
    // A post uses its representative file's date; expanded children stay together.
    const month =
      mediaView === 'timeline' && mediaSort !== 'name' ? timelineMonth(files[0].createdAt) : null;
    if (month && month !== previousMonth) {
      const heading = document.createElement('div');
      heading.className = 'media-date-header';
      heading.textContent = month;
      gridEl.appendChild(heading);
      previousMonth = month;
    }
    for (const [index, file] of displayed.entries()) {
      const card = renderMediaCard(file, stacked && displayed.length === 1 ? files : [file]);
      if (stacked && index === 0) {
        card.classList.add('person-post-stack');
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'person-stack-toggle';
        toggle.textContent = expandedPosts.has(key)
          ? `Collapse ${files.length} files`
          : `Show all ${files.length} files`;
        toggle.setAttribute('aria-expanded', String(expandedPosts.has(key)));
        toggle.onclick = () => {
          if (expandedPosts.has(key)) expandedPosts.delete(key);
          else expandedPosts.add(key);
          const toggles = renderGrid();
          toggles.get(key)?.focus({ preventScroll: true });
        };
        stackToggles.set(key, toggle);
        card.appendChild(toggle);
      }
      gridEl.appendChild(card);
    }
  }
  renderTagListBar();
  renderTagFilterBar();
  updateBulkBar();
  return stackToggles;
}

function personPostKey(file) {
  try {
    const source = new URL(file.sourceUrl);
    if (!['http:', 'https:'].includes(source.protocol)) return file.url;
    const host = source.hostname.toLowerCase();
    if (host !== 'tiktok.com' && !host.endsWith('.tiktok.com')) return file.url;
    const match = /^\/@[^/]+\/(?:video|photo)\/(\d+)\/?$/.exec(source.pathname);
    if (match) return `tiktok:${match[1]}`;
    // An identical short link identifies a post, but distinct aliases cannot
    // be resolved synchronously without a network request.
    if (['vm.tiktok.com', 'vt.tiktok.com'].includes(host) && /^\/[^/]+\/?$/.test(source.pathname)) {
      return `tiktok-short:${host}${source.pathname.replace(/\/$/, '')}`;
    }
  } catch {
    // Missing or malformed provenance remains an independent file.
  }
  return file.url;
}

function timelineMonth(createdAt) {
  const timestamp = Number(createdAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(
    new Date(timestamp * 1000),
  );
}

// Same select-mode pattern as app.js's Library tab (see setMediaSelectMode/
// updateMediaBulkBar there) — a person's own grid gets the same bulk
// favorite/delete path, scoped to just this person's files.
function setSelectMode(on) {
  selectMode = on;
  if (!on) selectedUrls.clear();
  selectToggleBtn.textContent = on ? 'Cancel' : 'Select';
  selectToggleBtn.classList.toggle('active', on);
  selectToggleBtn.setAttribute('aria-pressed', String(on));
  const scrollY = window.scrollY;
  renderGrid();
  window.scrollTo?.({ top: scrollY, behavior: 'instant' });
}

function updateBulkBar() {
  const currentUrls = new Set(currentFiles.map((file) => file.url));
  for (const url of selectedUrls) {
    if (!currentUrls.has(url)) selectedUrls.delete(url);
  }
  const n = selectedUrls.size;
  const visibleFiles = currentFiles.filter((file) => !typeFilter || file.type === typeFilter);
  const allSelected =
    visibleFiles.length > 0 && visibleFiles.every((file) => selectedUrls.has(file.url));
  selectAllBtn.hidden = !selectMode;
  selectAllBtn.disabled = visibleFiles.length === 0;
  selectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
  bulkBarEl.hidden = !selectMode || n === 0;
  bulkCountEl.textContent = `${n} selected`;
}

// Single-file counterpart to bulkDeleteSelected below, for the lightbox's
// 'd' shortcut (lightbox.js's options.delete.onDelete) — this page has no
// per-card delete button of its own (only bulk-select), so this is the only
// single-file delete path here. Returns true only once the file is
// actually gone, same contract app.js's deleteMediaFile uses, so the
// lightbox knows whether to advance/close versus a cancelled confirm() or a
// failed request where nothing changed.
async function deleteCurrentPersonMediaFile(url) {
  const label = decodeURIComponent(url.split('/').pop() || url);
  if (!window.confirm(`Delete "${label}"? This removes the file from disk and cannot be undone.`))
    return false;
  try {
    await fetchJson('/api/media/media', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    await loadPerson();
    return true;
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
    return false;
  }
}

async function bulkDeleteSelected() {
  const urls = Array.from(selectedUrls);
  if (!urls.length) return;
  // A collapsed stack selects every file in its post, including ones the user
  // never saw individually, so name the post count when it differs.
  const selectedPosts = new Set(
    currentFiles.filter((file) => selectedUrls.has(file.url)).map(personPostKey),
  ).size;
  const scope =
    selectedPosts > 0 && selectedPosts < urls.length
      ? ` from ${selectedPosts} post${selectedPosts === 1 ? '' : 's'}`
      : '';
  if (
    !window.confirm(
      `Delete ${urls.length} file${urls.length === 1 ? '' : 's'}${scope}? This removes them from disk and cannot be undone.`,
    )
  )
    return;
  try {
    const result = await fetchJson('/api/media/batch', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls }),
    });
    const { failedUrls } = partitionBatchDeleteResult(result, urls);
    selectedUrls = new Set(failedUrls);
    setSelectMode(failedUrls.length > 0);
    await loadPerson();
    if (failedUrls.length) {
      showToast(
        `${failedUrls.length} file${failedUrls.length === 1 ? '' : 's'} could not be deleted and remain selected.`,
        'error',
      );
    }
  } catch (err) {
    showToast(`Bulk delete failed: ${err.message}`, 'error');
  }
}

async function bulkFavoriteSelected() {
  // Same as app.js's bulkFavoriteSelectedMedia — already-favorited
  // selections are skipped, this button only ever means "favorite these".
  const toFavorite = Array.from(selectedUrls).filter((url) => !favoriteUrls.has(url));
  if (!toFavorite.length) return;
  const results = await Promise.allSettled(
    toFavorite.map((url) =>
      fetchJson('/api/media/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      }).then(() => url),
    ),
  );
  let failed = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') favoriteUrls.add(result.value);
    else failed++;
  }
  setSelectMode(false);
  if (failed) showToast(`${failed} file(s) could not be favorited.`, 'error');
}

function renderMediaCard(file, selectionFiles = [file]) {
  emptyStateEl.hidden = true;
  const openThisFile = () => {
    const visibleFiles = typeFilter
      ? currentFiles.filter((item) => item.type === typeFilter)
      : currentFiles;
    const clickedIndex = visibleFiles.indexOf(file);
    openLightbox(visibleFiles, clickedIndex >= 0 ? clickedIndex : 0, {
      favorite: lightboxFavoriteOptions,
      delete: { onDelete: deleteCurrentPersonMediaFile },
    });
  };

  // Select mode swaps the thumb's click from "open lightbox" to "toggle
  // selection" — same pattern as app.js's Library tab.
  const toggleSelected = () => {
    const allSelected = selectionFiles.every((item) => selectedUrls.has(item.url));
    for (const item of selectionFiles) {
      if (allSelected) selectedUrls.delete(item.url);
      else selectedUrls.add(item.url);
    }
    updateBulkBar();
    return !allSelected;
  };
  const card = buildMediaCard(file, {
    compactMetadata: true,
    onOpen: openThisFile,
    onTagClick: setTagFilter,
    selection: {
      enabled: selectMode,
      label:
        selectionFiles.length > 1 ? `Select all ${selectionFiles.length} files in this post` : null,
      isSelected: () => selectionFiles.every((item) => selectedUrls.has(item.url)),
      onToggle: toggleSelected,
    },
    favorite: {
      isFavorite: () => favoriteUrls.has(file.url),
      onToggle: () => toggleFav(file),
    },
  });
  return card;
}

// GET /tiktok/profile-summary/:username scrapes the live TikTok profile page
// (headless-Chromium fallback when the plain fetch gets WAF-gated — see
// lib/tiktokProfileScraper.js), so it's neither instant nor free. Cached in
// sessionStorage per handle so switching tag filters or revisiting the same
// person within a browsing session doesn't re-trigger a scrape each time.
const TIKTOK_PROFILE_CACHE_TTL_MS = 60 * 60 * 1000; // 1h

function getCachedTiktokProfile(handle) {
  try {
    const raw = sessionStorage.getItem(`tiktok-profile:${handle}`);
    if (!raw) return null;
    const { fetchedAt, profile } = JSON.parse(raw);
    if (Date.now() - fetchedAt > TIKTOK_PROFILE_CACHE_TTL_MS) return null;
    return profile;
  } catch {
    return null;
  }
}

function setCachedTiktokProfile(handle, profile) {
  try {
    sessionStorage.setItem(
      `tiktok-profile:${handle}`,
      JSON.stringify({ fetchedAt: Date.now(), profile }),
    );
  } catch {
    // storage full/unavailable (private browsing, quota) — skip caching,
    // not fatal, just means the next load re-fetches
  }
}

function renderTiktokProfile(profile) {
  tiktokProfileEl.innerHTML = '';
  if (!profile) {
    tiktokProfileEl.hidden = true;
    return;
  }

  if (profile.avatar) {
    const avatar = document.createElement('img');
    avatar.className = 'tiktok-profile-avatar';
    avatar.src = profile.avatar;
    avatar.alt = '';
    avatar.loading = 'lazy';
    tiktokProfileEl.appendChild(avatar);
  }

  const body = document.createElement('div');
  body.className = 'tiktok-profile-body';

  const nameLine = document.createElement('div');
  nameLine.className = 'person-profile-name';
  nameLine.textContent = profile.nickname || profile.uniqueId || '';
  if (profile.verified) {
    const badge = document.createElement('span');
    badge.className = 'tiktok-profile-verified';
    badge.textContent = ' ✓';
    badge.title = 'Verified';
    nameLine.appendChild(badge);
  }
  body.appendChild(nameLine);

  if (profile.signature) {
    const bio = document.createElement('p');
    bio.className = 'tiktok-profile-bio';
    bio.textContent = profile.signature;
    body.appendChild(bio);
  }

  const stats = document.createElement('div');
  stats.className = 'tiktok-profile-stats';
  const statFields = [
    ['followerCount', 'followers'],
    ['followingCount', 'following'],
    ['heartCount', 'likes'],
    ['videoCount', 'videos'],
  ];
  for (const [field, label] of statFields) {
    const value = formatCount(profile[field]);
    if (value == null) continue;
    const stat = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = value;
    stat.appendChild(strong);
    stat.append(` ${label}`);
    stats.appendChild(stat);
  }
  if (stats.children.length) body.appendChild(stats);

  tiktokProfileEl.appendChild(body);
  tiktokProfileEl.hidden = false;
}

// `requestId` is loadPerson()'s own request token (see loadPersonRequestId) —
// a slow profile-summary scrape can still be in flight when a newer
// loadPerson() call (another tag-filter click, or this same person reloading
// after a face reassignment) lands and even fails, in which case this
// function's eventual render must not clobber whatever that newer call
// already put on screen. Same guard shape loadPerson() itself uses.
async function loadTiktokProfile(handle, requestId) {
  if (!handle) {
    renderTiktokProfile(null);
    return;
  }
  const name = handle.replace(/^@/, '');
  const cached = getCachedTiktokProfile(name);
  if (cached) {
    if (requestId === loadPersonRequestId) renderTiktokProfile(cached);
    return;
  }
  // hide until it loads — no stale card from a previous page view
  if (requestId === loadPersonRequestId) renderTiktokProfile(null);
  try {
    const profile = await fetchJson(`/tiktok/profile-summary/${encodeURIComponent(name)}`);
    // Superseded by a newer person load — checked before the cache write
    // too, not just the render: two overlapping requests for the same
    // handle (e.g. a tag-filter click landing mid-scrape) could otherwise
    // let this stale response's cache write clobber a fresher one the
    // newer request already stored, and the next page view within the
    // cache TTL would read the stale data back.
    if (requestId !== loadPersonRequestId) return;
    setCachedTiktokProfile(name, profile);
    renderTiktokProfile(profile);
  } catch {
    // best-effort: a broken/rate-limited/private-account scrape just leaves
    // the card hidden, same as no handle at all — never blocks the rest of
    // the page
  }
}

// Every non-file field (name/count/faces/tags/etc.) is identical across
// every page of the same person — only files/total/offset/limit vary — so
// the first page's response doubles as the base object, with later pages
// only contributing more entries to append to its files array.
//
// `isActive()` is checked before every next-page request — without it, a
// superseded call (two quick tag-filter clicks, or prev/next spammed on a
// person with hundreds of files) would keep fetching every remaining page
// for a view nobody's looking at anymore before loadPerson()'s own
// requestId check finally discards the result. Returns null the moment
// it's no longer active, rather than a partial file list that would be
// wrong to render anyway.
async function fetchAllPersonFiles(id, tag, isActive) {
  const tagQuery = tag ? `tag=${encodeURIComponent(tag)}&` : '';
  const sortQuery = `sort=${encodeURIComponent(mediaSort)}&`;
  const files = [];
  let offset = 0;
  let person = null;
  for (;;) {
    if (!isActive()) return null;
    const page = await fetchJson(
      `/api/media/persons/${encodeURIComponent(id)}?${tagQuery}${sortQuery}limit=${PERSON_FILES_PAGE_SIZE}&offset=${offset}`,
    );
    if (!person) person = page;
    files.push(...(page.files || []));
    offset += (page.files || []).length;
    if (!page.files || !page.files.length || offset >= page.total) break;
  }
  return { ...person, files };
}

async function loadPerson() {
  const requestId = ++loadPersonRequestId;
  const id = new URLSearchParams(window.location.search).get('id');
  if (!id) {
    titleEl.textContent = 'No person specified';
    metaEl.textContent = '';
    titleSepEl.hidden = true;
    errorEl.hidden = false;
    errorEl.textContent = 'This page needs a ?id= in the URL — go back and click a person’s photo.';
    return;
  }

  errorEl.hidden = true;
  renderGridSkeleton(gridEl, 10);
  // Same reasoning as gridEl above — cleared unconditionally before the
  // fetch, not just on success, so a failure (most commonly this exact
  // person having just been deleted by rejectFaceDetection() removing
  // their last face) doesn't leave stale face crops for a person that no
  // longer exists sitting on screen. focusedFaceIndex/pendingRejectIds are
  // index/id-keyed into whatever currentFaces holds — a failed reload
  // otherwise left the previous person's pending-reject bar (and its ids)
  // sitting on top of the "Could not load person" error state.
  currentFaces = [];
  focusedFaceIndex = -1;
  pendingRejectIds.clear();
  renderFaces();

  try {
    const person = await fetchAllPersonFiles(
      id,
      tagFilter,
      () => requestId === loadPersonRequestId,
    );
    if (!person || requestId !== loadPersonRequestId) return; // superseded by a newer request
    document.title = `${person.name || person.id} — Rollcall`;
    currentPersonName = person.name || person.id;
    currentPersonId = person.id;
    renameBtn.hidden = false;

    // person.name is free-text (renamed via the UI, could be anything)
    // — link to TikTok only when this person actually has one. Prefer
    // identityHandle (the handle rebuildPersons() actually built this
    // person from — see lib/faceIndexer.js's getPersonWithFaces) over
    // scanning this person's own files for the first one with an author
    // handle: for a handle-less person both are absent/empty, but for a
    // person merged out of a second handle (mergePerson() doesn't touch
    // identityHandle) the file-scan would pick an arbitrary,
    // file-order-dependent handle instead of the canonical one.
    const handle =
      person.identityHandle || (person.files || []).find((f) => f.author?.handle)?.author?.handle;
    if (handle) {
      const link = document.createElement('a');
      link.href = `https://www.tiktok.com/${handle.startsWith('@') ? handle : `@${handle}`}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = person.name || person.id;
      titleEl.replaceChildren(link);
    } else {
      titleEl.textContent = person.name || person.id;
    }
    loadTiktokProfile(handle, requestId);
    currentPersonHandle = handle || null;
    // Nothing to offer once the name already matches this handle — either
    // rebuildPersons() already defaulted to it (see faceIndexer.js's
    // defaultName), or a previous click on this same button did.
    autonameBtn.hidden = !handle || handle === currentPersonName;
    if (handle) {
      autonameBtn.textContent = `Use ${handle.startsWith('@') ? handle : `@${handle}`}`;
    }
    // Unlike autonameBtn, this one stays offered regardless of the current
    // name — downloading the rest of their profile is still useful after
    // a rename, not just until one happens.
    downloadProfileBtn.hidden = !handle;
    setPersonFavoriteState(Boolean(person.favorite));
    const confidence =
      typeof person.confidence === 'number' && person.count > 1
        ? `${Math.round(person.confidence * 100)}%`
        : '—';
    metaEl.textContent =
      `${person.count} detected face${person.count === 1 ? '' : 's'} · face similarity ${confidence} · ` +
      `${person.total} media file${person.total === 1 ? '' : 's'}` +
      (tagFilter ? ` matching ${tagFilter}` : '');
    titleSepEl.hidden = false;

    currentFiles = person.files || [];
    currentTags = person.tags || [];
    currentFaces = person.faces || [];
    // pendingRejectIds was already cleared unconditionally before the
    // fetch above (see the pre-fetch reset) — this just re-derives
    // focusedFaceIndex against the newly loaded currentFaces.length,
    // since that wasn't known yet at that point.
    focusedFaceIndex = facesExpanded && currentFaces.length > 0 ? 0 : -1;
    await loadFavorites();
    await loadPersonNames();
    wirePersonNav();
    buildHeaderMergeDatalist();
    renderGrid();
    renderFaces();
  } catch (err) {
    if (requestId !== loadPersonRequestId) return; // superseded by a newer request
    // Also the expected path once the last file for this person gets
    // deleted — the person itself is gone (404), not a real failure.
    titleEl.textContent = 'Could not load person';
    metaEl.textContent = '';
    titleSepEl.hidden = true;
    errorEl.hidden = false;
    errorEl.textContent = err.message;
    gridEl.setAttribute('aria-busy', 'false');
    renderTiktokProfile(null);
    prevPersonBtn.hidden = true;
    nextPersonBtn.hidden = true;
    mergeInput.disabled = true;
    mergeInput.title = 'No other people to merge into yet';
  }
}

// Compacts the person header (see app.css's .sticky-top.is-stuck)
// once .sticky-top is actually pinned to the viewport top — position:sticky
// gives no "am I stuck" signal on its own, so this watches a zero-height
// sentinel sitting in normal flow immediately above .sticky-top: once
// scrolling carries the sentinel out of view, the sticky group must be
// pinned (it has nowhere left to sit but the viewport top).
function wireStickyHeader() {
  const sentinel = document.getElementById('sticky-sentinel');
  const stickyTop = document.getElementById('sticky-top');
  if (!sentinel || !stickyTop || typeof IntersectionObserver === 'undefined') return;
  const observer = new IntersectionObserver(([entry]) => {
    stickyTop.classList.toggle('is-stuck', !entry.isIntersecting);
  });
  observer.observe(sentinel);
}

// Rename-in-place — pencil button next to the title swaps in
// #person-rename-row (input + Save/Cancel), same PATCH /persons/:id
// endpoint (and error handling) as app.js's People-grid rename.
function openRenameRow() {
  renameInput.value = currentPersonName || '';
  renameRowEl.hidden = false;
  renameInput.focus();
  renameInput.select();
}

function closeRenameRow() {
  renameRowEl.hidden = true;
}

async function patchPersonName(name) {
  if (!currentPersonId) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(currentPersonId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    await loadPerson();
  } catch (err) {
    showToast(`Rename failed: ${err.message}`, 'error');
  }
}

async function saveRename() {
  const trimmed = renameInput.value.trim();
  if (!trimmed) return;
  closeRenameRow();
  await patchPersonName(trimmed);
}

renameBtn.addEventListener('click', openRenameRow);
renameCancelBtn.addEventListener('click', closeRenameRow);
renameSaveBtn.addEventListener('click', saveRename);
renameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveRename();
  else if (e.key === 'Escape') closeRenameRow();
});

// Far-right "Rename" button — one click, no typing: sets this person's
// name straight to whichever TikTok @handle their own media carries (see
// currentPersonHandle in loadPerson()). Only shown when a handle actually
// exists and isn't already the name.
autonameBtn.addEventListener('click', () => {
  if (currentPersonHandle) patchPersonName(currentPersonHandle);
});

// "Download Profile" — same POST /tiktok/download-profile the People tab's
// own download bar uses (see app.js's startProfileDownload), just
// triggered here with the handle this person's own media already carries
// instead of a typed username. Blocks server-side until every video in
// the page's been attempted (see that route's own docstring), so this can
// take a while for a busy account.
async function startPersonProfileDownload() {
  if (!currentPersonHandle) return;
  const username = currentPersonHandle.replace(/^@/, '');
  downloadProfileBtn.disabled = true;
  downloadProfileStatusEl.classList.remove('error', 'success');
  downloadProfileStatusEl.textContent = `Downloading @${username}'s profile…`;
  try {
    const result = await fetchJson('/tiktok/download-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username }),
    });
    downloadProfileStatusEl.classList.add('success');
    downloadProfileStatusEl.textContent = `@${result.username}: downloaded ${result.downloaded}, skipped ${result.skipped} already-saved${result.failed.length ? `, ${result.failed.length} failed` : ''}.`;
  } catch (err) {
    downloadProfileStatusEl.classList.add('error');
    downloadProfileStatusEl.textContent = `Profile download failed: ${err.message}`;
  } finally {
    downloadProfileBtn.disabled = false;
  }
}

downloadProfileBtn.addEventListener('click', startPersonProfileDownload);

// "Favorite" — bookmarks this whole person, distinct from the per-file ★
// on each media card in the review grid below (see toggleFav()). Reflects
// server state via aria-pressed rather than a class alone so it's also
// exposed to assistive tech, same convention as the face-review "Unpin"
// buttons' title text.
function setPersonFavoriteState(favorited) {
  personFavoriteBtn.setAttribute('aria-pressed', String(favorited));
  personFavoriteBtn.textContent = favorited ? '★ Favorited' : '☆ Favorite';
  personFavoriteBtn.title = favorited
    ? 'Remove this person from favorites'
    : 'Favorite this person';
}

async function togglePersonFavorite() {
  if (!currentPersonId) return;
  personFavoriteBtn.disabled = true;
  try {
    const result = await fetchJson(`/api/media/persons/${encodeURIComponent(currentPersonId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true }), // toggle — see the route's own comment
    });
    setPersonFavoriteState(result.favorite);
  } catch (err) {
    showToast(`Could not update favorite: ${err.message}`, 'error');
  } finally {
    personFavoriteBtn.disabled = false;
  }
}

personFavoriteBtn.addEventListener('click', togglePersonFavorite);
selectToggleBtn.addEventListener('click', () => setSelectMode(!selectMode));
selectAllBtn.addEventListener('click', () => {
  const visibleFiles = currentFiles.filter((file) => !typeFilter || file.type === typeFilter);
  const allSelected =
    visibleFiles.length > 0 && visibleFiles.every((file) => selectedUrls.has(file.url));
  for (const file of visibleFiles) {
    if (allSelected) selectedUrls.delete(file.url);
    else selectedUrls.add(file.url);
  }
  renderGrid();
});
bulkFavoriteBtn.addEventListener('click', bulkFavoriteSelected);
bulkDeleteBtn.addEventListener('click', bulkDeleteSelected);
mediaSortSelect.addEventListener('change', () => {
  mediaSort = mediaSortSelect.value;
  savePersonBrowseState();
  loadPerson();
});
typeFilterSelect.addEventListener('change', () => {
  typeFilter = typeFilterSelect.value || null;
  const visibleUrls = new Set(
    currentFiles.filter((file) => !typeFilter || file.type === typeFilter).map((file) => file.url),
  );
  for (const url of selectedUrls) {
    if (!visibleUrls.has(url)) selectedUrls.delete(url);
  }
  savePersonBrowseState();
  renderGrid();
});
mediaDensitySelect.addEventListener('change', () => {
  mediaDensity = mediaDensitySelect.value;
  gridEl.dataset.density = mediaDensity;
  savePersonBrowseState();
});
groupPostsInput.addEventListener('change', () => {
  groupPosts = groupPostsInput.checked;
  savePersonBrowseState();
  renderGrid();
});
mediaViewSelect.addEventListener('change', () => {
  mediaView = mediaViewSelect.value;
  savePersonBrowseState();
  renderGrid();
});

// "/" jumps to the People tab's search box (see app.js) — this page has
// no local search input, so it's a full navigation. app.js's init reads
// ?focus=search to focus it once there.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || isTypingTarget(document.activeElement)) return;
  e.preventDefault();
  window.location.href = '/?tab=people&focus=search';
});

// Face-review mode shortcuts — j/k (or ←/→) move focus, x queues/unqueues
// the focused face for removal, m jumps into its "Move to…" input, Enter
// confirms the pending-reject batch, Escape drops it. Only live while the
// review grid is actually expanded, same as the checks lightbox.js's own
// keyboard nav does against isTypingTarget so typing in the merge/rename/
// move inputs elsewhere on this page never gets hijacked.
document.addEventListener('keydown', (e) => {
  if (!facesExpanded || isTypingTarget(document.activeElement)) return;
  switch (e.key) {
    case 'j':
    case 'ArrowRight':
      e.preventDefault();
      moveFaceFocus(1);
      break;
    case 'k':
    case 'ArrowLeft':
      e.preventDefault();
      moveFaceFocus(-1);
      break;
    case 'x':
      e.preventDefault();
      toggleFocusedFacePending();
      break;
    case 'm':
      e.preventDefault();
      faceCardEls[focusedFaceIndex]?.moveInputEl?.focus();
      break;
    case 'Enter':
      // Scoped to the pending bar's own two buttons, not "any button
      // anywhere" — the "Review N faces" toggle that opens this mode
      // stays focused after being clicked (normal browser behavior), and
      // that focus shouldn't block the shortcut it just turned on. Cancel
      // and Reject selected do have their own native Enter-activates-
      // click behavior worth preserving, though.
      if (pendingRejectIds.size === 0 || facesPendingBarEl.contains(document.activeElement)) return;
      e.preventDefault();
      confirmPendingRejects();
      break;
    case 'Escape':
      if (pendingRejectIds.size === 0) return;
      e.preventDefault();
      cancelPendingRejects();
      break;
    default:
      break;
  }
});

restorePersonBrowseState();
resyncStoredToken();
wireStickyHeader();
loadPerson();
