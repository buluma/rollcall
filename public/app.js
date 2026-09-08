"use strict";

const statusBar = document.getElementById("status-bar");
const coverageEl = document.getElementById("coverage");
const grid = document.getElementById("persons-grid");
const emptyState = document.getElementById("empty-state");
const searchInput = document.getElementById("search");
const hideSinglesCheckbox = document.getElementById("hide-singles");
const scanBtn = document.getElementById("scan-btn");
const downloadUrlInput = document.getElementById("download-url");
const downloadQualitySelect = document.getElementById("download-quality");
const downloadBtn = document.getElementById("download-btn");
const downloadStatus = document.getElementById("download-status");
const mediaGrid = document.getElementById("media-grid");
const mediaEmptyState = document.getElementById("media-empty-state");
const personsLoadMoreBtn = document.getElementById("persons-load-more");
const mediaLoadMoreBtn = document.getElementById("media-load-more");

const PAGE_SIZE = 60;

let persons = [];
let personsOffset = 0;
let personsTotal = 0;
// Every person's {id, name} — separate from `persons` (which only ever
// holds the currently-loaded page once pagination is in play) so the
// "Merge into…" dropdown can offer every person, not just whoever's on
// screen. Refreshed whenever `persons` is reset (see refreshPersons).
let allPersonNames = [];
let searchTerm = "";
let searchDebounce = null;
let mediaFiles = [];
let mediaOffset = 0;
let mediaTotal = 0;
let favoriteUrls = new Set();
let mediaViewMode = "all"; // 'all' | 'favorites';
// Favorites mode's own data, fetched from /api/media/favorites/media rather
// than filtered out of mediaFiles (which only ever holds the currently
// loaded page(s) of the *unfiltered* list) — a favorite outside whatever
// page happened to be loaded would otherwise render as "no favorites yet"
// until "Load more" happened to reach it. Same shape of bug persons search
// had before it moved server-side (see refreshPersons()).
let favoriteMediaFiles = [];

// Bumped on every refreshPersons()/refreshMedia() call; a response only gets
// to mutate state if it's still the most recently issued request for that
// resource. Without this, a double-clicked "Load more" (two overlapping
// requests reading the same offset) or a search response that resolves out
// of order can interleave and corrupt persons/mediaFiles or the offset.
let personsRequestId = 0;
let mediaRequestId = 0;
let mediaCoverage = { indexed: [], detected: [] };

// getStoredToken/setStoredToken/fetchJson/resyncStoredToken now live in
// common.js (shared with person.js) — loaded before this script, see
// index.html.

async function refreshStatus() {
  try {
    const status = await fetchJson("/api/media/index-status");
    statusBar.classList.remove("error");
    const parts = [`sidecar: ${status.sidecar}`, `model: ${status.model}`];
    if (status.running) {
      parts.push(`indexing: ${status.done}/${status.total} (${status.phase})`);
    } else {
      parts.push("idle");
    }
    if (status.error) parts.push(`last error: ${status.error}`);
    statusBar.textContent = parts.join(" · ");
    return status;
  } catch (err) {
    statusBar.classList.add("error");
    statusBar.textContent = `Status unavailable: ${err.message}`;
    return null;
  }
}

async function refreshCoverage() {
  try {
    const coverage = await fetchJson("/api/media/face-coverage");
    mediaCoverage = coverage;
    coverageEl.textContent = `${coverage.detected.length} of ${coverage.indexed.length} indexed files have faces`;
  } catch {
    coverageEl.textContent = "";
  }
}

async function loadFavorites() {
  try {
    const data = await fetchJson("/api/media/favorites");
    favoriteUrls = new Set(data.favorites || []);
  } catch {
    favoriteUrls = new Set();
  }
}

async function toggleFav(url) {
  try {
    const data = await fetchJson("/api/media/favorites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (data.favorited) {
      favoriteUrls.add(url);
    } else {
      favoriteUrls.delete(url);
    }
    // The favorites view's own data (favoriteMediaFiles) doesn't update
    // itself — re-fetch it so un-starring something while looking at the
    // Favorites tab actually drops it from view instead of lingering until
    // the next tab switch.
    if (mediaViewMode === "favorites") {
      await refreshMedia(true);
    } else {
      renderMedia();
    }
  } catch (err) {
    alert(`Favorite toggle failed: ${err.message}`);
  }
}

// reset=true starts over from the first page (a fresh scan, a new download,
// initial load); reset=false appends the next page ("Load more" click) —
// fetching everything at once stopped scaling once a media dir hit a few
// hundred files (hundreds of <img>/<video> tags all loading at once).
// Favorites mode ignores paging entirely (see favoriteMediaFiles above) —
// there's no "page" of favorites to reset or append to.
async function refreshMedia(reset = true) {
  const requestId = ++mediaRequestId;

  if (mediaViewMode === "favorites") {
    try {
      const data = await fetchJson("/api/media/favorites/media");
      if (requestId !== mediaRequestId) return;
      favoriteMediaFiles = data.media || [];
      renderMedia();
    } catch (err) {
      if (requestId !== mediaRequestId) return;
      favoriteMediaFiles = [];
      mediaGrid.innerHTML = "";
      mediaEmptyState.hidden = false;
      mediaEmptyState.textContent = `Could not load favorites: ${err.message}`;
      mediaLoadMoreBtn.hidden = true;
    }
    return;
  }

  const offset = reset ? 0 : mediaOffset;
  if (!reset) mediaLoadMoreBtn.disabled = true;
  try {
    const data = await fetchJson(
      `/api/media/media-list?limit=${PAGE_SIZE}&offset=${offset}`,
    );
    if (requestId !== mediaRequestId) return; // superseded by a newer request
    mediaFiles = reset ? data.files || [] : mediaFiles.concat(data.files || []);
    mediaOffset = offset + (data.files || []).length;
    mediaTotal =
      typeof data.total === "number" ? data.total : mediaFiles.length;
    renderMedia();
  } catch (err) {
    if (requestId !== mediaRequestId) return;
    if (reset) mediaFiles = [];
    mediaGrid.innerHTML = "";
    mediaEmptyState.hidden = false;
    mediaEmptyState.textContent = `Could not load media: ${err.message}`;
    mediaLoadMoreBtn.hidden = true;
  } finally {
    if (requestId === mediaRequestId) mediaLoadMoreBtn.disabled = false;
  }
}

function renderMedia() {
  const filtered =
    mediaViewMode === "favorites" ? favoriteMediaFiles : mediaFiles;
  mediaGrid.innerHTML = "";
  mediaEmptyState.hidden = filtered.length > 0;
  mediaEmptyState.textContent =
    mediaViewMode === "favorites"
      ? "No favorites yet — click the star on any media card."
      : "No media files yet — download something or drop files into FACE_MEDIA_DIR.";

  for (const file of filtered) {
    mediaGrid.appendChild(renderMediaCard(file));
  }

  mediaLoadMoreBtn.hidden =
    mediaViewMode === "favorites" ? true : mediaOffset >= mediaTotal;
}

function renderMediaCard(file) {
  const card = document.createElement("div");
  card.className = "media-card";

  const thumb = document.createElement("div");
  thumb.className =
    file.type === "video" ? "media-thumb is-video" : "media-thumb";
  // Full playback happens in the lightbox (autoplay, prev/next) — this
  // inline element is a click target/thumbnail only, not a player.
  thumb.tabIndex = 0;
  thumb.setAttribute("role", "button");
  thumb.setAttribute(
    "aria-label",
    `Open ${file.type === "video" ? "video" : "image"} ${decodeURIComponent(file.url.split("/").pop() || file.url)}`,
  );
  const openThisFile = () => {
    const clickedIndex = mediaFiles.indexOf(file);
    openLightbox(mediaFiles, clickedIndex >= 0 ? clickedIndex : 0);
  };

  if (file.type === "video") {
    const video = document.createElement("video");
    video.src = file.url;
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true; // otherwise iOS Safari hijacks hover-play into fullscreen
    // TikTok's own cover frame (lib/mediaMeta.js) — shows instantly
    // instead of waiting on preload=metadata to paint a real frame,
    // and works even for a video the browser hasn't decoded yet.
    if (file.coverUrl) video.poster = file.coverUrl;
    wireHoverPlay(video);
    thumb.appendChild(video);
  } else {
    const img = document.createElement("img");
    img.src = file.url;
    img.alt = file.url;
    img.loading = "lazy";
    thumb.appendChild(img);
  }
  thumb.addEventListener("click", openThisFile);
  thumb.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openThisFile();
    }
  });
  card.appendChild(thumb);

  const row = document.createElement("div");
  row.className = "media-row";

  const badge = document.createElement("span");
  if (mediaCoverage.detected.includes(file.url)) {
    badge.className = "media-badge faces";
    badge.textContent = "Faces found";
  } else if (mediaCoverage.indexed.includes(file.url)) {
    badge.className = "media-badge no-faces";
    badge.textContent = "No faces";
  } else {
    badge.className = "media-badge unscanned";
    badge.textContent = "Not scanned yet";
  }
  row.appendChild(badge);

  const favBtn = document.createElement("button");
  favBtn.className = "fav-btn";
  favBtn.textContent = favoriteUrls.has(file.url) ? "★" : "☆";
  favBtn.title = favoriteUrls.has(file.url)
    ? "Remove from favorites"
    : "Add to favorites";
  favBtn.onclick = (e) => {
    e.stopPropagation();
    toggleFav(file.url);
    favBtn.textContent = favoriteUrls.has(file.url) ? "★" : "☆";
    favBtn.title = favoriteUrls.has(file.url)
      ? "Remove from favorites"
      : "Add to favorites";
  };
  row.appendChild(favBtn);

  const deleteBtn = document.createElement("button");
  deleteBtn.className = "danger media-delete-btn";
  deleteBtn.textContent = "Delete";
  deleteBtn.title = "Delete this file";
  deleteBtn.onclick = () => deleteMediaFile(file.url);
  row.appendChild(deleteBtn);

  card.appendChild(row);

  card.appendChild(renderMediaCardMeta(file));

  return card;
}

// Search now runs server-side (see faceRoutes.js's ?search=) rather than
// filtering an in-memory array — that array only ever holds the loaded
// page(s), not the full person list, once pagination is in play.
async function refreshPersons(reset = true) {
  const offset = reset ? 0 : personsOffset;
  const requestId = ++personsRequestId;
  if (!reset) personsLoadMoreBtn.disabled = true;
  try {
    const term = encodeURIComponent(searchTerm.trim());
    const minCount = hideSinglesCheckbox.checked ? "&minCount=2" : "";
    // A reset means something meaningful changed (search, mutation,
    // initial load, post-scan refresh) — refresh the merge dropdown's
    // full list too, in parallel, so renderPersons() below has it ready
    // rather than rendering once with stale/empty dropdowns and needing
    // a second pass. Skipped on "Load more" (reset=false), which never
    // changes who exists.
    const [data] = await Promise.all([
      fetchJson(
        `/api/media/persons?limit=${PAGE_SIZE}&offset=${offset}&search=${term}${minCount}`,
      ),
      reset ? refreshAllPersonNames() : Promise.resolve(),
    ]);
    if (requestId !== personsRequestId) return; // superseded by a newer request
    persons = reset ? data.persons || [] : persons.concat(data.persons || []);
    personsOffset = offset + (data.persons || []).length;
    personsTotal = typeof data.total === "number" ? data.total : persons.length;
    renderPersons();
  } catch (err) {
    if (requestId !== personsRequestId) return;
    statusBar.classList.add("error");
    statusBar.textContent = `Could not load persons: ${err.message}`;
  } finally {
    if (requestId === personsRequestId) personsLoadMoreBtn.disabled = false;
  }
}

// Own request-id counter, separate from personsRequestId: refreshPersons()
// checks personsRequestId only after both fetches in its Promise.all
// settle, by which point this function would already have committed
// allPersonNames — so two overlapping refreshPersons(reset=true) calls
// (e.g. a rename firing right as a debounced search resolves) could let an
// older /persons-names response land after a newer one already did.
let personNamesRequestId = 0;

async function refreshAllPersonNames() {
  const requestId = ++personNamesRequestId;
  try {
    const data = await fetchJson("/api/media/persons-names");
    if (requestId !== personNamesRequestId) return; // superseded by a newer request
    allPersonNames = data.persons || [];
  } catch {
    // Non-fatal — the merge dropdown just falls back to whatever it had
    // (possibly stale/incomplete), rather than blocking the page.
  }
}

function renderPersons() {
  grid.innerHTML = "";
  emptyState.hidden = persons.length > 0;
  emptyState.textContent =
    personsTotal === 0
      ? searchTerm.trim() || hideSinglesCheckbox.checked
        ? "No persons match the current filters."
        : 'No persons indexed yet. Set FACE_MEDIA_DIR and click "Scan & index media".'
      : "No persons match your search.";

  for (const person of persons) {
    grid.appendChild(renderPersonCard(person));
  }

  personsLoadMoreBtn.hidden = personsOffset >= personsTotal;
}

function renderPersonCard(person) {
  const card = document.createElement("div");
  card.className = "person-card";

  const img = document.createElement("img");
  img.src = person.faceUrl || "";
  img.alt = person.name || person.id;
  img.loading = "lazy";
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.title = `View all media for ${person.name || person.id}`;
  const openDetail = () => {
    window.location.href = `/person.html?id=${encodeURIComponent(person.id)}`;
  };
  img.addEventListener("click", openDetail);
  img.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openDetail();
    }
  });
  card.appendChild(img);

  const nameRow = document.createElement("div");
  nameRow.className = "name-row";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.value = person.name || "";
  nameInput.placeholder = person.id;
  nameRow.appendChild(nameInput);

  const saveBtn = document.createElement("button");
  saveBtn.textContent = "Save";
  saveBtn.onclick = () => renamePerson(person.id, nameInput.value);
  nameRow.appendChild(saveBtn);

  card.appendChild(nameRow);

  const meta = document.createElement("div");
  meta.className = "person-meta";
  const confidence =
    typeof person.confidence === "number"
      ? `${Math.round(person.confidence * 100)}%`
      : "—";
  meta.innerHTML = `<span>${person.count} face${person.count === 1 ? "" : "s"}</span><span>confidence ${confidence}</span>`;
  card.appendChild(meta);

  const actions = document.createElement("div");
  actions.className = "person-actions";

  const mergeSelect = document.createElement("select");
  const placeholderOpt = document.createElement("option");
  placeholderOpt.textContent = "Merge into…";
  placeholderOpt.value = "";
  mergeSelect.appendChild(placeholderOpt);
  // allPersonNames, not `persons` — the latter is only the currently
  // loaded page once pagination is in play; merge needs to offer every
  // person, not just whoever's on screen.
  for (const other of allPersonNames) {
    if (other.id === person.id) continue;
    const opt = document.createElement("option");
    opt.value = other.id;
    opt.textContent = other.name || other.id;
    mergeSelect.appendChild(opt);
  }
  mergeSelect.onchange = () => {
    if (mergeSelect.value) mergePerson(person.id, mergeSelect.value);
  };
  actions.appendChild(mergeSelect);

  const deleteBtn = document.createElement("button");
  deleteBtn.textContent = "Delete";
  deleteBtn.className = "danger";
  deleteBtn.onclick = () => deletePerson(person.id, person.name || person.id);
  actions.appendChild(deleteBtn);

  card.appendChild(actions);

  return card;
}

async function renamePerson(id, name) {
  const trimmed = name.trim();
  if (!trimmed) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: trimmed }),
    });
    await refreshPersons();
  } catch (err) {
    alert(`Rename failed: ${err.message}`);
  }
}

async function mergePerson(sourceId, targetId) {
  if (
    !confirm("Merge this person into the selected one? This cannot be undone.")
  ) {
    renderPersons();
    return;
  }
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(sourceId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mergeInto: targetId }),
    });
    await refreshPersons();
  } catch (err) {
    alert(`Merge failed: ${err.message}`);
  }
}

async function deletePerson(id, label) {
  if (!confirm(`Delete "${label}"? This cannot be undone.`)) return;
  try {
    await fetchJson(`/api/media/persons/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    await refreshPersons();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

// Deleting a file can leave a person with zero faces left (the backend
// drops that person entirely — see faceIndexer.deleteMediaFile), so this
// refreshes both grids rather than just splicing the one card out.
async function deleteMediaFile(url) {
  const label = decodeURIComponent(url.split("/").pop() || url);
  if (
    !confirm(
      `Delete "${label}"? This removes the file from disk and cannot be undone.`,
    )
  )
    return;
  try {
    await fetchJson("/api/media/media", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    await refreshCoverage();
    await refreshMedia();
    await refreshPersons();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

async function startScan() {
  scanBtn.disabled = true;
  try {
    const result = await fetchJson("/api/media/index-faces", {
      method: "POST",
    });
    statusBar.textContent = `Indexing started: ${result.total} files queued…`;
    pollWhileIndexing();
  } catch (err) {
    alert(`Could not start indexing: ${err.message}`);
    scanBtn.disabled = false;
  }
}

let downloadIndexingPending = false;
const MAX_STATUS_FETCH_RETRIES = 5;

async function pollWhileIndexing(staleRetries = 0) {
  const status = await refreshStatus();

  // refreshStatus() returns null when the status fetch itself failed
  // (network hiccup, cancelled auth prompt, etc) — that's not the same as
  // "indexing finished successfully", so don't fall through to the
  // completed-with-no-error branch below on a null status.
  if (status === null) {
    if (staleRetries >= MAX_STATUS_FETCH_RETRIES) {
      scanBtn.disabled = false;
      if (downloadIndexingPending) {
        downloadIndexingPending = false;
        downloadStatus.classList.add("error");
        downloadStatus.textContent =
          "Could not confirm indexing finished — check status above.";
      }
      return;
    }
    setTimeout(() => pollWhileIndexing(staleRetries + 1), 2000);
    return;
  }

  if (status.running) {
    setTimeout(() => pollWhileIndexing(), 2000);
    return;
  }

  scanBtn.disabled = false;
  await refreshCoverage();
  await refreshPersons();
  await refreshMedia();
  if (downloadIndexingPending) {
    downloadIndexingPending = false;
    if (status.error) {
      downloadStatus.classList.add("error");
      downloadStatus.textContent = `Indexing failed: ${status.error}`;
    } else {
      downloadStatus.classList.remove("error");
      downloadStatus.classList.add("success");
      downloadStatus.textContent = "Indexing complete — see persons below.";
    }
  }
}

async function startDownload() {
  const url = downloadUrlInput.value.trim();
  if (!url) return;

  downloadBtn.disabled = true;
  downloadStatus.classList.remove("error", "success");
  downloadStatus.textContent = "Downloading…";

  try {
    const quality = downloadQualitySelect.value || undefined;
    const result = await fetchJson("/tiktok/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, quality }),
    });
    const count = result.files?.length || 0;
    downloadStatus.classList.add("success");
    downloadStatus.textContent = `Saved ${count} file${count === 1 ? "" : "s"}, indexing…`;
    downloadUrlInput.value = "";
    downloadIndexingPending = true;
    await refreshMedia();
    pollWhileIndexing();
  } catch (err) {
    downloadStatus.classList.add("error");
    downloadStatus.textContent = `Download failed: ${err.message}`;
  } finally {
    downloadBtn.disabled = false;
  }
}

searchInput.addEventListener("input", (e) => {
  searchTerm = e.target.value;
  // Debounced so it re-queries the server (search now runs there, not
  // client-side over an in-memory list) at most once per pause in typing.
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => refreshPersons(true), 300);
});

hideSinglesCheckbox.addEventListener("change", () => refreshPersons(true));

personsLoadMoreBtn.addEventListener("click", () => refreshPersons(false));
mediaLoadMoreBtn.addEventListener("click", () => refreshMedia(false));

scanBtn.addEventListener("click", startScan);
downloadBtn.addEventListener("click", startDownload);
downloadUrlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") startDownload();
});

const favFilterBtn = document.getElementById("fav-filter-btn");
const allMediaBtn = document.getElementById("all-media-btn");

function setFilterActive(active) {
  if (active === "favorites") {
    favFilterBtn.classList.add("active");
    allMediaBtn.classList.remove("active");
  } else {
    allMediaBtn.classList.add("active");
    favFilterBtn.classList.remove("active");
  }
}

favFilterBtn.addEventListener("click", () => {
  mediaViewMode = mediaViewMode === "favorites" ? "all" : "favorites";
  setFilterActive(mediaViewMode);
  refreshMedia(true);
});
allMediaBtn.addEventListener("click", () => {
  mediaViewMode = "all";
  setFilterActive("all");
  refreshMedia(true);
});

(async function init() {
  resyncStoredToken();

  await refreshStatus();
  await refreshCoverage();
  await loadFavorites();
  await refreshPersons();
  await refreshMedia();
})();
