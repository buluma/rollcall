// Hide: the backquote key or a Hide button covers the page with a made-up
// terminal until the Return button is used. See docs/SVELTEKIT.md.
//
// A plain script in the head of app.html rather than part of the app, so that a
// reload while hidden is covered in its first frame and the tab never names the
// app. It is a cover, not a lock: before it lifts, +layout.svelte checks the
// sign-in and the Vault (`rollcall-cover-lifting`).
(() => {
  const KEY = 'rollcall-hidden';
  // Everything on the cover is fictional. Never put a real host, user or path
  // on it, nor the name of this app. `[ok|text]` colors a part (app.css).
  const TITLE = 'phoenix: make check';
  const ICON =
    "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='7' fill='%23777'/></svg>";
  const SESSION = `[path|~/phoenix] $ git pull
Updating 4e1c07a..b92d3f6
Fast-forward
 docs/setup.md          |  6 [ok|+++]
 src/export/csv.ts      | 21 [ok|++++++++]
 src/schedule/queue.ts  | 14 [ok|+++++]
 test/export.test.ts    | 38 [ok|++++++++++++]
 4 files changed, 79 insertions(+)

[path|~/phoenix] $ git log --oneline -3
[mark|b92d3f6] Quote commas in exported rows
[mark|a07be51] Retry a queued job after a lost connection
[mark|93fd2c8] Describe the local database setup

[path|~/phoenix] $ make check
lint     [ok|ok]   0 problems
types    [ok|ok]   148 files
build    [ok|ok]   2.4 s

  [ok|✓] config       18 passed   0.3 s
  [ok|✓] parser       64 passed   1.1 s
  [ok|✓] storage      41 passed   2.8 s
  [ok|✓] schedule     27 passed   1.9 s
  [ok|✓] export       33 passed   0.7 s

183 passed, 0 failed

`;

  const root = document.documentElement;
  let hidden = false;
  let leaving = false;
  /** Whether the other tabs can see that this one is hidden. */
  let shared = true;
  /** @type {HTMLDialogElement} */
  let cover;
  /** @type {HTMLButtonElement} */
  let back;
  // What the page had before, put back on return.
  let title = '';
  let icon = '';
  /** @type {Element | null} */
  let focused = null;
  /** @type {Map<HTMLMediaElement, boolean>} */
  let muted = new Map();

  const stored = () => {
    try {
      return localStorage.getItem(KEY) !== null;
    } catch {
      return false;
    }
  };

  function buildCover() {
    cover = document.createElement('dialog');
    cover.className = 'hide-cover';
    cover.setAttribute('aria-labelledby', 'hide-cover-title');
    const scroll = document.createElement('div');
    scroll.className = 'hide-cover-log';
    scroll.setAttribute('aria-hidden', 'true');
    const log = document.createElement('pre');
    scroll.append(log);
    SESSION.split(/\[(\w+)\|(.*?)\]/).forEach((text, index, parts) => {
      if (index % 3 === 0) log.append(text);
      if (index % 3 !== 2) return;
      const part = document.createElement('span');
      part.className = `hide-cover-${parts[index - 1]}`;
      part.textContent = text;
      log.append(part);
    });
    const prompt = document.createElement('div');
    const heading = document.createElement('h1');
    heading.id = 'hide-cover-title';
    heading.textContent = 'Paused.';
    back = document.createElement('button');
    back.type = 'button';
    back.textContent = 'Return';
    back.addEventListener('click', () => void leave(true));
    prompt.append(heading, ' Press ', back, ' to continue');
    cover.append(scroll, prompt);
    // The page's own document-wide handlers must not see what happens here.
    for (const type of ['click', 'pointerdown', 'pointerup'])
      cover.addEventListener(type, (event) => event.stopPropagation());
    cover.addEventListener('cancel', (event) => event.preventDefault());
    // Browsers close a dialog on a repeated Escape or Back whatever the page says.
    cover.addEventListener('close', () => {
      if (hidden && !cover.open) cover.showModal();
    });
  }

  // What opened last lies on top, and a modal dialog takes the rest out of reach.
  function keepOnTop() {
    if (!cover.open) return;
    cover.close();
    cover.showModal();
  }
  const dialogs = new MutationObserver((records) => {
    if (
      records.some(
        ({ target }) => target !== cover && target instanceof HTMLDialogElement && target.open,
      )
    )
      keepOnTop();
  });
  const titles = new MutationObserver(() => {
    if (document.title === TITLE) return;
    title = document.title;
    document.title = TITLE;
  });
  /** @param {Event} event */
  const stay = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const iconLink = () =>
    /** @type {HTMLLinkElement | null} */ (document.querySelector('link[rel="icon"]'));
  const players = () =>
    /** @type {NodeListOf<HTMLVideoElement & {webkitDisplayingFullscreen?: boolean, webkitExitFullscreen?: () => void}>} */ (
      document.querySelectorAll('video, audio')
    );

  // All in the task of the key press, before anything else is drawn or heard.
  function raise() {
    if (hidden) return;
    hidden = true;
    focused = document.activeElement;
    if (!cover) buildCover();
    root.toggleAttribute('data-covered', true);
    // Next to the body, which does not exist yet when a reload starts hidden.
    root.append(cover);
    cover.showModal();
    dialogs.observe(root, { subtree: true, attributeFilter: ['open'] });
    document.addEventListener('fullscreenchange', keepOnTop);
    for (const type of ['wheel', 'touchmove'])
      window.addEventListener(type, stay, { capture: true, passive: false });

    // A player that was still loading falls back to muted when it is paused.
    muted = new Map([...players()].map((player) => [player, player.muted]));
    for (const player of players()) {
      player.pause();
      // The full screen of iPhones lies outside the page.
      if (player.webkitDisplayingFullscreen) player.webkitExitFullscreen?.();
    }
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    navigator.mediaSession?.setActionHandler('play', () => {});

    title = document.title;
    document.title = TITLE;
    titles.observe(document.head, { childList: true, characterData: true, subtree: true });
    const link = iconLink();
    if (link) {
      icon = link.href;
      link.href = ICON;
    }
    window.dispatchEvent(new Event('rollcall-covered'));
  }

  function lower() {
    hidden = false;
    dialogs.disconnect();
    titles.disconnect();
    document.removeEventListener('fullscreenchange', keepOnTop);
    for (const type of ['wheel', 'touchmove'])
      window.removeEventListener(type, stay, { capture: true });
    for (const [player, value] of muted) player.muted = value;
    muted.clear();
    navigator.mediaSession?.setActionHandler('play', null);
    document.title = title;
    const link = iconLink();
    if (link) link.href = icon;
    root.toggleAttribute('data-covered', false);
    cover.close();
    cover.remove();
    if (focused instanceof HTMLElement && focused.isConnected)
      focused.focus({ preventScroll: true });
    focused = null;
    window.dispatchEvent(new Event('rollcall-uncovered'));
  }

  /** @param {boolean} byUser False when another tab returned. */
  async function leave(byUser) {
    if (leaving || !hidden) return;
    leaving = true;
    try {
      /** @type {Promise<unknown>[]} */
      const checks = [];
      window.dispatchEvent(
        new CustomEvent('rollcall-cover-lifting', {
          detail: { waitUntil: (/** @type {Promise<unknown>} */ check) => checks.push(check) },
        }),
      );
      await Promise.all(checks);
      // Hidden again while this tab was still checking.
      if (!byUser && stored()) return;
      try {
        localStorage.removeItem(KEY);
      } catch {
        // Nothing was stored then either.
      }
      lower();
    } finally {
      leaving = false;
    }
  }

  function hide() {
    if (hidden) return;
    try {
      localStorage.setItem(KEY, 'on');
      shared = true;
    } catch {
      // Only this tab hides, until it is reloaded.
      shared = false;
    }
    raise();
  }

  function follow() {
    if (stored()) raise();
    else if (shared) void leave(false);
  }

  const NOT_TEXT = ['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset'];
  /** @param {KeyboardEvent} event */
  function typing(event) {
    const target = event.composedPath()[0];
    return (
      event.isComposing ||
      (target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLTextAreaElement ||
          (target instanceof HTMLInputElement && ![...NOT_TEXT, 'submit'].includes(target.type))))
    );
  }

  const MOVES = /^(Escape|Arrow(Up|Down|Left|Right)|Page(Up|Down)|Home|End)$/;
  // First in line for every key, so none reaches the page while it is hidden.
  /** @param {KeyboardEvent} event */
  function onKey(event) {
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    if (hidden) {
      event.stopImmediatePropagation();
      // Only a fresh Enter or Space on the button returns.
      const press = event.key === 'Enter' || event.key === ' ';
      if (plain && (MOVES.test(event.key) || (press && (event.repeat || event.target !== back))))
        event.preventDefault();
      return;
    }
    // By its position, left of 1: on many layouts it types something else.
    if (event.type !== 'keydown' || event.code !== 'Backquote' || !plain || typing(event)) return;
    stay(event);
    hide();
  }

  // Code of the page that plays something meanwhile waits for good: the user
  // starts it after the return. A rejection would make players retry muted.
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function () {
    return hidden ? new Promise(() => {}) : play.call(this);
  };
  // For a start from outside the page, such as a media key.
  window.addEventListener(
    'play',
    (event) => {
      if (hidden && event.target instanceof HTMLMediaElement) event.target.pause();
    },
    true,
  );

  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKey, true);
  window.addEventListener('rollcall-hide', hide);
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === KEY) follow();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) follow();
  });
  if (stored()) raise();
})();
