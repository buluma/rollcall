'use strict';
/* exported openLightbox */

// Minimal media lightbox shared by index.html's media grid and person.html's
// per-person grid — click a card, get a full-screen popup with autoplay
// (video)/pause and prev/next. Scoped down from a much bigger reference
// implementation (telegram-media-downloader's viewer.js): no scrubber
// thumbnails, trim editor, PiP, or resume-position. The DOM is built once, lazily, and
// reused for every open() rather than duplicated into every page's HTML.
//
// Keyboard: Escape closes, ←/→ or p/n navigate, Space/k toggles video
// play/pause, f toggles favorite (only when the caller passed
// options.favorite to openLightbox() — see its docstring below), i toggles
// the metadata panel (author/caption/tags/faces-in-file/source link — same
// data common.js's renderMediaCardMeta already puts on a grid card, plus a
// GET /api/media/media-faces lookup this file adds), d deletes the current
// file (only when the caller passed options.delete — see its docstring
// below; the caller's own onDelete does the actual confirm()/request, same
// as every other delete path in this app), Tab stays trapped inside the
// dialog.

(function () {
  let list = [];
  let index = 0;
  // Bumped on every openLightbox() — deleteCurrentFile() awaits a
  // confirm()+request round trip that can easily outlive the dialog it
  // started in (close, reopen on a different file list while it's still
  // pending), so it captures this before awaiting and checks it hasn't
  // moved on before touching `list`/`index` at all.
  let openToken = 0;
  let root = null;
  let stage = null;
  let counterEl = null;
  let prevBtn = null;
  let nextBtn = null;
  let closeBtn = null;
  let mediaEl = null;
  let favBtn = null;
  let downloadBtn = null;
  let fullscreenBtn = null;
  let fitBtn = null;
  let zoomOutBtn = null;
  let zoomInBtn = null;
  let speedBtn = null;
  let sourceBtn = null;
  let revealBtn = null;
  let deleteBtn = null;
  let infoBtn = null;
  let reverseSearchBtn = null;
  let metaPanel = null;
  let liveRegion = null;
  // Whether the current (image-only) file is shown at its natural size
  // instead of scaled to fit the stage — reset on every render() (a new
  // file's own dimensions make the old file's choice meaningless), not
  // carried across navigation.
  let actualSize = false;
  let zoomLevel = 1;
  // Whether the metadata panel is open — reset to false on every
  // openLightbox() (see there) rather than remembered across opens, same
  // as favoriteOptions/list/index are always reset fresh per open.
  let metaOpen = false;
  // Bumped on every render() so a slow media-faces fetch from a file the
  // user has since navigated away from can't clobber the panel with
  // stale content — same pattern as wireHoverPlay's hoverToken.
  let metaToken = 0;
  // The faces placeholder built by the most recent renderMetaPanel(), and
  // the metaToken value it's already been (or is being) fetched for —
  // lets toggleMetaPanel() start that fetch the moment the panel opens
  // without a second renderMetaPanel() pass, and skip it if this file's
  // faces are already loaded/loading.
  let currentFacesWrap = null;
  let facesLoadedToken = null;
  // { isFavorite(url) => bool, onToggleFavorite(url) => Promise|void },
  // set per openLightbox() call — the lightbox has no favorites state of
  // its own, callers (app.js/person.js) already track that per page.
  // null when a caller doesn't pass one, hiding the star entirely rather
  // than showing a button that does nothing.
  let favoriteOptions = null;
  // { onDelete(url) => Promise<boolean> }, set per openLightbox() call —
  // same reasoning as favoriteOptions: the lightbox has no delete logic
  // of its own (no confirm(), no endpoint), it just calls the caller's
  // own delete path (app.js's deleteMediaFile, person.js's
  // deleteCurrentPersonMediaFile) and reacts to whether it actually
  // happened. null when a caller doesn't pass one, disabling the 'd'
  // shortcut entirely rather than trying a delete that goes nowhere.
  let deleteOptions = null;
  let onReverseSearch = null;
  // Guards against a second 'd' press starting a second confirm()/request
  // while the first is still in flight (awaiting the user's answer to the
  // native confirm dialog counts as "in flight" too).
  let deleteInFlight = false;
  // Standard WAI-ARIA dialog focus management: remember what had focus
  // before opening (so closing gives it back — e.g. the thumbnail that
  // was clicked/Enter-activated) and trap Tab inside the dialog while
  // it's open, so keyboard users can't tab out into the page behind it.
  let previouslyFocused = null;

  function build() {
    if (root) return;

    root = document.createElement('div');
    root.className = 'lightbox';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Media viewer');

    closeBtn = document.createElement('button');
    closeBtn.className = 'lightbox-action-btn lightbox-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeLightbox);

    prevBtn = document.createElement('button');
    prevBtn.className = 'lightbox-nav lightbox-prev';
    prevBtn.setAttribute('aria-label', 'Previous');
    prevBtn.textContent = '‹';
    prevBtn.addEventListener('click', () => navigate(-1));

    nextBtn = document.createElement('button');
    nextBtn.className = 'lightbox-nav lightbox-next';
    nextBtn.setAttribute('aria-label', 'Next');
    nextBtn.textContent = '›';
    nextBtn.addEventListener('click', () => navigate(1));

    favBtn = document.createElement('button');
    favBtn.className = 'lightbox-action-btn lightbox-fav';
    favBtn.type = 'button';
    favBtn.addEventListener('click', toggleFavorite);

    downloadBtn = document.createElement('a');
    downloadBtn.className = 'lightbox-action-btn lightbox-download';
    downloadBtn.download = '';
    downloadBtn.textContent = '⬇';
    downloadBtn.setAttribute('aria-label', 'Download');
    downloadBtn.setAttribute('title', 'Download');

    sourceBtn = document.createElement('a');
    sourceBtn.className = 'lightbox-action-btn lightbox-source';
    sourceBtn.target = '_blank';
    sourceBtn.rel = 'noopener noreferrer';
    sourceBtn.textContent = '↗';
    sourceBtn.setAttribute('aria-label', 'Open original or source');
    sourceBtn.setAttribute('title', 'Open original or source');

    revealBtn = document.createElement('a');
    revealBtn.className = 'lightbox-action-btn lightbox-reveal';
    revealBtn.textContent = '⌖';
    revealBtn.setAttribute('aria-label', 'Reveal in Library');
    revealBtn.setAttribute('title', 'Reveal in Library');
    // The SvelteKit client navigates without a page load, which would leave
    // this overlay open on top of the revealed Library.
    revealBtn.addEventListener('click', () => closeLightbox());

    deleteBtn = document.createElement('button');
    deleteBtn.className = 'lightbox-action-btn lightbox-delete is-danger';
    deleteBtn.type = 'button';
    deleteBtn.textContent = '⌫';
    deleteBtn.setAttribute('aria-label', 'Delete media');
    deleteBtn.setAttribute('title', 'Delete media');
    deleteBtn.addEventListener('click', deleteCurrentFile);

    fitBtn = document.createElement('button');
    fitBtn.className = 'lightbox-action-btn lightbox-fit';
    fitBtn.type = 'button';
    fitBtn.textContent = '⤢';
    fitBtn.setAttribute('aria-pressed', 'false');
    fitBtn.setAttribute('aria-label', 'Actual size');
    fitBtn.setAttribute('title', 'Actual size');
    fitBtn.addEventListener('click', toggleActualSize);

    zoomOutBtn = document.createElement('button');
    zoomOutBtn.className = 'lightbox-action-btn lightbox-zoom-out';
    zoomOutBtn.type = 'button';
    zoomOutBtn.textContent = '−';
    zoomOutBtn.setAttribute('aria-label', 'Zoom out');
    zoomOutBtn.setAttribute('title', 'Zoom out');
    zoomOutBtn.addEventListener('click', () => setZoom(zoomLevel - 0.25));

    zoomInBtn = document.createElement('button');
    zoomInBtn.className = 'lightbox-action-btn lightbox-zoom-in';
    zoomInBtn.type = 'button';
    zoomInBtn.textContent = '+';
    zoomInBtn.setAttribute('aria-label', 'Zoom in');
    zoomInBtn.setAttribute('title', 'Zoom in');
    zoomInBtn.addEventListener('click', () => setZoom(zoomLevel + 0.25));

    speedBtn = document.createElement('button');
    speedBtn.className = 'lightbox-action-btn lightbox-speed';
    speedBtn.type = 'button';
    speedBtn.setAttribute('aria-label', 'Playback speed');
    speedBtn.setAttribute('title', 'Change playback speed');
    speedBtn.addEventListener('click', cyclePlaybackSpeed);

    fullscreenBtn = document.createElement('button');
    fullscreenBtn.className = 'lightbox-action-btn lightbox-fullscreen';
    fullscreenBtn.type = 'button';
    fullscreenBtn.textContent = '⛶';
    fullscreenBtn.setAttribute('aria-pressed', 'false');
    fullscreenBtn.setAttribute('aria-label', 'Fullscreen');
    fullscreenBtn.setAttribute('title', 'Fullscreen');
    fullscreenBtn.addEventListener('click', toggleFullscreen);

    infoBtn = document.createElement('button');
    infoBtn.className = 'lightbox-action-btn lightbox-info';
    infoBtn.type = 'button';
    infoBtn.textContent = 'ⓘ';
    infoBtn.setAttribute('aria-pressed', 'false');
    infoBtn.addEventListener('click', toggleMetaPanel);

    reverseSearchBtn = document.createElement('button');
    reverseSearchBtn.className = 'lightbox-action-btn lightbox-reverse-search';
    reverseSearchBtn.type = 'button';
    reverseSearchBtn.textContent = '⌕';
    reverseSearchBtn.setAttribute('aria-label', 'Find similar images');
    reverseSearchBtn.setAttribute('title', 'Find similar images');
    reverseSearchBtn.addEventListener('click', () => {
      const file = list[index];
      if (!file || file.type !== 'image' || !onReverseSearch) return;
      closeLightbox();
      onReverseSearch(file);
    });

    // One consistent action area (top-right) instead of controls
    // scattered across separately-positioned corners — favorite,
    // download, fit/actual-size, fullscreen, details, close, in that
    // order, all sharing .lightbox-action-btn's look/size.
    const actions = document.createElement('div');
    actions.className = 'lightbox-actions';
    actions.append(
      favBtn,
      infoBtn,
      downloadBtn,
      sourceBtn,
      revealBtn,
      reverseSearchBtn,
      deleteBtn,
      zoomOutBtn,
      fitBtn,
      zoomInBtn,
      speedBtn,
      fullscreenBtn,
      closeBtn,
    );

    stage = document.createElement('div');
    stage.className = 'lightbox-stage';

    counterEl = document.createElement('div');
    counterEl.className = 'lightbox-counter';

    // Visually hidden — screen readers announce the current item/count
    // on every navigate()/render() without a sighted user seeing a
    // second, redundant counter (see app.css's .sr-only).
    liveRegion = document.createElement('div');
    liveRegion.className = 'sr-only';
    liveRegion.setAttribute('aria-live', 'polite');

    metaPanel = document.createElement('div');
    metaPanel.className = 'lightbox-meta';
    metaPanel.hidden = true;

    root.append(prevBtn, stage, nextBtn, counterEl, actions, liveRegion, metaPanel);
    document.body.appendChild(root);

    document.addEventListener('fullscreenchange', () => {
      if (!root) return;
      const isFull = document.fullscreenElement === root;
      fullscreenBtn.setAttribute('aria-pressed', String(isFull));
      fullscreenBtn.setAttribute('aria-label', isFull ? 'Exit fullscreen' : 'Fullscreen');
      fullscreenBtn.setAttribute('title', isFull ? 'Exit fullscreen' : 'Fullscreen');
    });

    // Backdrop click (anywhere that isn't the media itself or a
    // button) closes — mirrors clicking outside a modal.
    root.addEventListener('click', (e) => {
      if (e.target === root || e.target === stage) closeLightbox();
    });

    // Capture phase, not bubble — a click on the video's native
    // fullscreen button puts the *video element* into the Fullscreen
    // API, and Escape's first job in a real browser is exiting that;
    // some browsers don't reliably bubble that same keydown back up to
    // a document-level bubble-phase listener afterwards, leaving the
    // (still-open, no-longer-fullscreen) lightbox looking stuck with
    // one Escape press. Capture fires before any of that.
    document.addEventListener('keydown', onKeydown, { capture: true });
  }

  function onKeydown(e) {
    if (!root || root.hidden) return;
    if (e.key === 'Escape') {
      // closeLightbox() also exits fullscreen if needed — always
      // fully close on Escape rather than requiring a second press
      // after the browser's own fullscreen-exit (see the
      // capture-phase comment above).
      closeLightbox();
      return;
    }
    // 'p'/'n' are letter-key aliases for the same prev/next the
    // arrow keys and buttons already do — 'k'/'f' below are aliases
    // too (play/pause, favorite), matching the YouTube-ish keys some
    // users expect instead of hunting for the on-screen buttons.
    if (e.key === 'ArrowLeft' || e.key === 'p') {
      navigate(-1);
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'n') {
      navigate(1);
      return;
    }
    if (e.key === 'Tab') {
      trapTab(e);
      return;
    }
    // Skip Space specifically when a modal button has focus — this
    // listener runs on the capture phase (see above), which fires
    // before a focused <button>'s own native Space-activates-click
    // behavior. Without this check, Space on the close/prev/next/fav
    // button would re-trigger play/pause instead of activating the
    // button it's actually focused on. 'k'/'f' don't have that native
    // per-button semantics (only Space/Enter do), so they're not
    // guarded by it — openLightbox() focuses closeBtn on open, which
    // would otherwise block both of them right after every open.
    const onModalButton =
      document.activeElement === closeBtn ||
      document.activeElement === prevBtn ||
      document.activeElement === nextBtn ||
      document.activeElement === favBtn ||
      document.activeElement === downloadBtn ||
      document.activeElement === sourceBtn ||
      document.activeElement === revealBtn ||
      document.activeElement === reverseSearchBtn ||
      document.activeElement === deleteBtn ||
      document.activeElement === zoomOutBtn ||
      document.activeElement === zoomInBtn ||
      document.activeElement === speedBtn ||
      document.activeElement === fitBtn ||
      document.activeElement === fullscreenBtn ||
      document.activeElement === infoBtn;
    if (e.key === ' ' && onModalButton) return;
    if ((e.key === ' ' || e.key === 'k') && mediaEl && mediaEl.tagName === 'VIDEO') {
      e.preventDefault();
      togglePlay();
      return;
    }
    if (e.key === 'f' && favoriteOptions) {
      toggleFavorite();
      return;
    }
    if (e.key === 'i') {
      toggleMetaPanel();
      return;
    }
    if (e.key === 'd' && deleteOptions) {
      deleteCurrentFile();
    }
  }

  function getFocusable() {
    // A <video controls> is natively focusable (its native UI lives in
    // browser-internal shadow DOM, not enumerable here, but Tab still
    // reaches it like any focusable element); a plain <img> isn't, so
    // only include mediaEl when it's actually a video — otherwise it'd
    // wrongly become this list's "last" stop even though focus can
    // never actually land on it, breaking the wrap-around below.
    // Order matters here — first/last below become the trap's
    // wrap-around points, so this has to match actual DOM order (see
    // build()'s root.append/actions.append), not an arbitrary list.
    // mediaEl (a focusable <video controls>) sits inside stage, which
    // is appended between prevBtn and nextBtn — so it belongs there,
    // not tacked onto the end after closeBtn.
    const els = [prevBtn];
    if (mediaEl && mediaEl.tagName === 'VIDEO') els.push(mediaEl);
    els.push(
      nextBtn,
      favBtn,
      infoBtn,
      downloadBtn,
      sourceBtn,
      revealBtn,
      reverseSearchBtn,
      deleteBtn,
      zoomOutBtn,
      fitBtn,
      zoomInBtn,
      speedBtn,
      fullscreenBtn,
      closeBtn,
    );
    // metaPanel's own links (source link, face chips) come after infoBtn
    // in DOM order (see build()'s root.append) — included only while the
    // panel is actually open, so Tab can reach them and wrap correctly
    // instead of the trap treating infoBtn as the last stop even when
    // there's more reachable content after it.
    if (metaPanel && !metaPanel.hidden) {
      els.push(...metaPanel.querySelectorAll('a'));
    }
    return els.filter((el) => el && !el.hidden && !el.disabled);
  }

  function trapTab(e) {
    const focusable = getFocusable();
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function togglePlay() {
    if (!mediaEl || mediaEl.tagName !== 'VIDEO') return;
    if (mediaEl.paused) mediaEl.play().catch(() => {});
    else mediaEl.pause();
  }

  // Toggles the whole dialog (not just the media element) into the
  // Fullscreen API — fullscreenchange (wired in build()) is what
  // actually flips the button's aria-pressed/label, since fullscreen can
  // also be exited by the browser itself (Escape, F11) without going
  // through this button at all.
  function toggleFullscreen() {
    if (!root) return;
    if (document.fullscreenElement === root) {
      document.exitFullscreen().catch(() => {});
    } else if (root.requestFullscreen) {
      root.requestFullscreen().catch(() => {});
    }
  }

  // Images only — toggles between fit-to-stage (the default) and the
  // image's natural size inside a scrollable stage. Reset on every
  // render() (see there) since a new file's own dimensions make the
  // previous file's choice meaningless.
  function toggleActualSize() {
    if (!mediaEl || mediaEl.tagName !== 'IMG') return;
    zoomLevel = 1;
    stage.classList.remove('is-zoomed');
    mediaEl.style.width = '';
    zoomOutBtn.disabled = false;
    zoomInBtn.disabled = false;
    actualSize = !actualSize;
    stage.classList.toggle('is-actual-size', actualSize);
    fitBtn.setAttribute('aria-pressed', String(actualSize));
    const label = actualSize ? 'Fit to screen' : 'Actual size';
    fitBtn.setAttribute('aria-label', label);
    fitBtn.setAttribute('title', label);
  }

  function setZoom(next) {
    if (!mediaEl || mediaEl.tagName !== 'IMG') return;
    zoomLevel = Math.max(0.5, Math.min(3, next));
    actualSize = false;
    stage.classList.remove('is-actual-size');
    stage.classList.toggle('is-zoomed', zoomLevel !== 1);
    mediaEl.style.width = zoomLevel === 1 ? '' : `${zoomLevel * 100}%`;
    fitBtn.setAttribute('aria-pressed', 'false');
    fitBtn.setAttribute('aria-label', 'Actual size');
    fitBtn.setAttribute('title', 'Actual size');
    zoomOutBtn.disabled = zoomLevel <= 0.5;
    zoomInBtn.disabled = zoomLevel >= 3;
    liveRegion.textContent = `Zoom ${Math.round(zoomLevel * 100)} percent`;
  }

  function cyclePlaybackSpeed() {
    if (!mediaEl || mediaEl.tagName !== 'VIDEO') return;
    const speeds = [0.5, 1, 1.5, 2];
    const current = speeds.indexOf(mediaEl.playbackRate);
    mediaEl.playbackRate = speeds[(current + 1) % speeds.length];
    speedBtn.textContent = `${mediaEl.playbackRate}×`;
    speedBtn.setAttribute('aria-label', `Playback speed ${mediaEl.playbackRate} times`);
  }

  function updateFavBtn() {
    const file = list[index];
    favBtn.hidden = !favoriteOptions || Boolean(file?.vaultLocked);
    if (favBtn.hidden) return;
    const isFav = Boolean(file && favoriteOptions.isFavorite(file.url));
    favBtn.textContent = isFav ? '★' : '☆';
    favBtn.setAttribute('aria-label', isFav ? 'Remove from favorites' : 'Add to favorites');
    favBtn.setAttribute('aria-pressed', String(isFav));
  }

  // Re-reads isFavorite() after the toggle promise settles rather than
  // just flipping the star locally — onToggleFavorite() is the actual
  // source of truth (it PATCHes the server and updates the caller's own
  // favoriteUrls set), and a failed toggle shouldn't leave the star
  // showing a state that never actually took.
  async function toggleFavorite() {
    const file = list[index];
    if (!file || file.vaultLocked || !favoriteOptions) return;
    await favoriteOptions.onToggleFavorite(file.url);
    if (list[index] === file) updateFavBtn(); // still on the same item
  }

  // Delegates the actual delete (confirm() + request) to the caller's own
  // onDelete, then reacts here based on whether it actually happened:
  // splice this file out of the lightbox's own list and either show the
  // next one or close if that was the last file. Deliberately doesn't
  // wait on the caller's own grid to catch up (it reloads/refetches on
  // its own schedule) — this list is this dialog's own copy, kept in
  // sync independently so the lightbox doesn't have to know how each
  // caller manages its state.
  async function deleteCurrentFile() {
    const token = openToken;
    const targetList = list;
    const file = list[index];
    if (!file || file.vaultLocked || !deleteOptions || deleteInFlight) return;
    deleteInFlight = true;
    deleteBtn.disabled = true;
    let deleted = false;
    try {
      deleted = await deleteOptions.onDelete(file.url);
    } finally {
      if (token === openToken) {
        deleteInFlight = false;
        deleteBtn.disabled = false;
      }
    }
    // A newer openLightbox() ran while the confirm()/request above was
    // pending (closed and reopened on a different file list) — that
    // session's own list/index, not this stale one, so there's nothing
    // left here that's still safe to touch.
    if (!deleted || token !== openToken) return;
    // By identity, not the (possibly stale, if the user navigated
    // during the pending request above) `index` captured at the top —
    // this still finds the right entry even if the current pointer has
    // since moved on to a different file.
    const removeAt = targetList.indexOf(file);
    if (removeAt === -1) return; // already gone somehow
    targetList.splice(removeAt, 1);
    if (!targetList.length) {
      closeLightbox();
      return;
    }
    // Keep showing whatever the user has since navigated to (if
    // anything) rather than snapping back to the deleted file's old
    // position — only shift the pointer when the removal actually
    // affects where it points.
    if (removeAt < index) index -= 1;
    else if (index >= targetList.length) index = targetList.length - 1;
    render();
  }

  function stopMedia() {
    if (mediaEl && mediaEl.tagName === 'VIDEO') {
      mediaEl.pause();
      mediaEl.removeAttribute('src');
      mediaEl.load();
    }
    mediaEl = null;
  }

  function render() {
    stage.innerHTML = '';
    stopMedia();
    actualSize = false;
    zoomLevel = 1;
    stage.classList.remove('is-actual-size');
    stage.classList.remove('is-zoomed');
    fitBtn.setAttribute('aria-pressed', 'false');
    fitBtn.setAttribute('aria-label', 'Actual size');
    fitBtn.setAttribute('title', 'Actual size');

    const file = list[index];
    if (!file) return;

    if (file.vaultLocked) {
      const lockedMessage = document.createElement('div');
      lockedMessage.className = 'lightbox-vault-locked';
      lockedMessage.setAttribute('role', 'status');
      lockedMessage.textContent = 'Vault locked. Unlock the Vault to view this media.';
      stage.appendChild(lockedMessage);
    } else if (file.type === 'video') {
      mediaEl = document.createElement('video');
      mediaEl.src = file.url;
      mediaEl.controls = true;
      if (file.coverUrl) mediaEl.poster = file.coverUrl;
      mediaEl.playsInline = true;
      mediaEl.className = 'lightbox-media';
      mediaEl.playbackRate = 1;
      // Auto-advance to the next item when a clip finishes, same as
      // autoplaying the next one — but only if there is a next one.
      mediaEl.addEventListener('ended', () => {
        if (index < list.length - 1) navigate(1);
      });
      stage.appendChild(mediaEl);
      // Autoplay-with-sound is blocked by most browsers on a
      // programmatic (non-gesture) play() unless already
      // muted — the click that opened this lightbox IS a user
      // gesture, but the next-clip auto-advance isn't, so fall back
      // to a muted start rather than silently failing to play.
      //
      // `thisMediaEl` (not the outer `mediaEl` variable) is what the
      // .catch() below acts on: if the user navigates again before
      // this promise settles, `mediaEl` has already moved on to a
      // newer element by the time it rejects — muting/replaying it
      // here would hit the wrong (stale) <video>.
      const thisMediaEl = mediaEl;
      const playPromise = thisMediaEl.play();
      if (playPromise?.catch) {
        playPromise.catch(() => {
          if (mediaEl !== thisMediaEl) return; // superseded by a newer clip
          thisMediaEl.muted = true;
          thisMediaEl.play().catch(() => {});
        });
      }
    } else {
      mediaEl = document.createElement('img');
      mediaEl.src = file.url;
      mediaEl.alt = file.url;
      mediaEl.className = 'lightbox-media';
      stage.appendChild(mediaEl);
    }

    const filename = decodeURIComponent(file.url.split('/').pop() || file.url);
    downloadBtn.href = file.url;
    downloadBtn.download = filename;
    sourceBtn.href = file.sourceUrl || file.url;
    revealBtn.href =
      document.documentElement.dataset.rollcallSvelte === 'true'
        ? `/library?reveal=${encodeURIComponent(file.url)}`
        : `/?tab=photos&reveal=${encodeURIComponent(file.url)}`;
    deleteBtn.hidden = file.vaultLocked || !deleteOptions;
    downloadBtn.hidden = Boolean(file.vaultLocked);
    sourceBtn.hidden = Boolean(file.vaultLocked);
    revealBtn.hidden = Boolean(file.vaultLocked);
    favBtn.hidden = Boolean(file.vaultLocked) || !favoriteOptions;
    reverseSearchBtn.hidden = file.vaultLocked || file.type !== 'image' || !onReverseSearch;
    // Fit/actual-size only means anything for an image already scaled
    // to the stage — a <video>'s own controls/aspect handle its sizing.
    fitBtn.hidden = file.vaultLocked || file.type === 'video';
    zoomOutBtn.hidden = file.vaultLocked || file.type === 'video';
    zoomInBtn.hidden = file.vaultLocked || file.type === 'video';
    zoomOutBtn.disabled = false;
    zoomInBtn.disabled = false;
    speedBtn.hidden = file.vaultLocked || file.type !== 'video';
    fullscreenBtn.hidden = Boolean(file.vaultLocked);
    speedBtn.textContent = '1×';
    speedBtn.setAttribute('aria-label', 'Playback speed 1 times');

    counterEl.textContent = `${index + 1} / ${list.length}`;
    counterEl.hidden = list.length <= 1;
    prevBtn.hidden = list.length <= 1;
    nextBtn.hidden = list.length <= 1;
    prevBtn.disabled = index <= 0;
    nextBtn.disabled = index >= list.length - 1;
    liveRegion.textContent = `${file.type === 'video' ? 'Video' : 'Image'} ${index + 1} of ${list.length}: ${filename}`;
    updateFavBtn();
    renderMetaPanel();
  }

  function toggleMetaPanel() {
    metaOpen = !metaOpen;
    metaPanel.hidden = !metaOpen;
    root.classList.toggle('has-meta', metaOpen);
    infoBtn.setAttribute('aria-pressed', String(metaOpen));
    infoBtn.setAttribute('aria-label', metaOpen ? 'Hide details' : 'Show details');
    // The local metadata (author/caption/tags/source link) is already
    // built by renderMetaPanel() regardless of open state — only the
    // faces-in-file fetch is deferred to here, so opening the panel
    // never sends that request (and the person/mediaUrls scan it costs
    // server-side) for files nobody ever looks at.
    if (metaOpen && currentFacesWrap && facesLoadedToken !== metaToken) {
      loadFaces(list[index], currentFacesWrap, metaToken);
    }
  }

  // Rebuilds the metadata panel's content for the current file — author,
  // stats, caption, hashtags, date (renderMediaCardMeta, same as a
  // grid card, minus tag-click filtering: the lightbox has no page-level
  // tag filter of its own to wire that into), a "View on TikTok" link off
  // file.sourceUrl, and a placeholder for the persons whose faces this
  // file contributed to — that section's actual fetch is deferred to
  // loadFaces() (see toggleMetaPanel()) so browsing with the panel closed
  // never fires it. Called on every render() regardless of whether the
  // panel is currently open, so toggling it open mid-browse never shows
  // stale content from whatever file was current the last time it was
  // open.
  function renderMetaPanel() {
    metaPanel.innerHTML = '';
    const file = list[index];
    const token = ++metaToken;
    currentFacesWrap = null;
    facesLoadedToken = null;
    if (!file) return;

    if (typeof renderMediaCardMeta === 'function') {
      metaPanel.appendChild(renderMediaCardMeta(file, null));
    }

    if (file.sourceUrl) {
      const link = document.createElement('a');
      link.className = 'lightbox-meta-source';
      link.href = file.sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View on TikTok ↗';
      metaPanel.appendChild(link);
    }

    const provenance = file.provenance || {};
    const origin = document.createElement('section');
    origin.className = 'lightbox-meta-provenance';
    const originHeading = document.createElement('div');
    originHeading.className = 'lightbox-meta-heading';
    originHeading.textContent = 'Import details';
    origin.appendChild(originHeading);
    const rows = [
      [
        'Arrival',
        provenance.arrivedAt
          ? `${new Date(provenance.arrivedAt * 1000).toLocaleString()}${provenance.arrivalBasis === 'discovered' ? ' (first discovered)' : ''}`
          : 'Arrival date unknown',
      ],
      [
        'Method',
        { upload: 'Upload', download: 'Download', filesystem: 'Filesystem discovery' }[
          provenance.method
        ] || 'Unknown',
      ],
      ['Source account', provenance.sourceAccount],
      ['Original filename', provenance.originalName || file.originalName],
      ['Import ID', provenance.importJobId],
    ];
    for (const [label, value] of rows) {
      if (!value) continue;
      const row = document.createElement('div');
      row.textContent =
        label === 'Arrival' && !provenance.arrivedAt
          ? 'Arrival date unknown'
          : `${label}: ${value}`;
      origin.appendChild(row);
    }
    metaPanel.appendChild(origin);

    const facesWrap = document.createElement('div');
    facesWrap.className = 'lightbox-meta-faces';
    metaPanel.appendChild(facesWrap);
    currentFacesWrap = facesWrap;
    if (metaOpen) loadFaces(file, facesWrap, token);
  }

  function loadFaces(file, facesWrap, token) {
    if (typeof fetchJson !== 'function') return;
    facesLoadedToken = token;
    fetchJson(`/api/media/media-faces?url=${encodeURIComponent(file.url)}`)
      .then((data) => {
        if (token !== metaToken) return; // navigated away meanwhile
        const persons = (data && data.persons) || [];
        if (!persons.length) return;
        const heading = document.createElement('div');
        heading.className = 'lightbox-meta-heading';
        heading.textContent = 'Faces in this file';
        facesWrap.appendChild(heading);
        const chips = document.createElement('div');
        chips.className = 'lightbox-meta-face-chips';
        for (const person of persons) {
          const chip = document.createElement('a');
          chip.className = 'tag-chip';
          chip.href =
            document.documentElement.dataset.rollcallSvelte === 'true' ||
            /^\/person\/[^/]+\/?$/.test(window.location.pathname)
              ? `/person/${encodeURIComponent(person.id)}`
              : `/person.html?id=${encodeURIComponent(person.id)}`;
          chip.textContent = person.name || 'Unnamed';
          chips.appendChild(chip);
        }
        facesWrap.appendChild(chips);
      })
      .catch(() => {
        // Best-effort — the rest of the panel (author/caption/
        // source link) is still useful without this section.
      });
  }

  function navigate(dir) {
    const next = index + dir;
    if (next < 0 || next >= list.length) return;
    index = next;
    render();
  }

  /**
   * Open the lightbox on `files[startIndex]`, with prev/next walking the
   * rest of `files`. `files` is `[{url, type: 'image'|'video'}, ...]` —
   * the same shape media-list/persons-names/etc already return, so
   * callers can pass their existing state array straight through.
   *
   * `options.favorite`, if given, is `{ isFavorite(url) => bool,
   * onToggleFavorite(url) => Promise|void }` — wires up the star
   * button and the 'f' shortcut against the caller's own favorites
   * state (app.js/person.js each already track their own). Omit it to
   * hide the star entirely rather than show one that does nothing.
   *
   * `options.delete`, if given, is `{ onDelete(url) => Promise<boolean> }`
   * — wires up the 'd' shortcut; onDelete should do its own confirm()
   * and request (same as every other delete path in this app) and
   * resolve true only once the file is actually gone, so the lightbox
   * knows to advance to the next file (or close, if that was the last
   * one) rather than a cancelled confirm or failed request leaving
   * nothing to react to. Omit it to disable the shortcut entirely.
   */
  function openLightbox(files, startIndex, options = {}) {
    build();
    openToken++;
    previouslyFocused = document.activeElement;
    list = Array.isArray(files) ? files : [];
    index = Math.max(0, Math.min(startIndex || 0, list.length - 1));
    favoriteOptions = options.favorite || null;
    deleteOptions = options.delete || null;
    onReverseSearch =
      typeof options.onReverseSearch === 'function' ? options.onReverseSearch : null;
    deleteInFlight = false;
    deleteBtn.disabled = false;
    metaOpen = false;
    metaPanel.hidden = true;
    root.classList.remove('has-meta');
    infoBtn.setAttribute('aria-pressed', 'false');
    infoBtn.setAttribute('aria-label', 'Show details');
    render();
    root.hidden = false;
    document.body.style.overflow = 'hidden';
    closeBtn.focus();
  }

  function closeLightbox() {
    if (!root) return;
    // Cover every close path (×, backdrop click, Escape) — closing
    // while a video is still in its own native fullscreen shouldn't
    // leave the browser stuck there after the popup itself is gone.
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    root.hidden = true;
    document.body.style.overflow = '';
    stage.innerHTML = '';
    stopMedia();
    // Give focus back to whatever opened this (the thumbnail that was
    // clicked/activated) rather than dropping it to <body> — standard
    // dialog-close behavior for keyboard/screen-reader users.
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
      previouslyFocused.focus();
    }
    previouslyFocused = null;
  }

  window.openLightbox = openLightbox;
})();
