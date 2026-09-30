'use strict';

// Shared helper for testing public/*.js — those files are plain browser
// <script>s (globals, not CommonJS modules) that talk to document/window/
// fetch directly, and this project's tests stay on the default `node`
// test environment (see package.json) rather than a real jsdom one: real
// `jsdom` is already a project dependency (lib/tiktokProfileScraper.js
// uses it), but its own dependency chain currently pulls in a pure-ESM
// package Jest's module loader can't require() (confirmed live —
// tests/tiktokProfileScraper.test.js already works around this the same
// way, via `jest.mock('jsdom', ...)`). So: a stub DOM run through `vm`,
// same idea every test in this file already used individually, just
// pulled into one place other test files can reuse instead of each
// hand-rolling their own.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

/**
 * Every id="..." found in a real public/*.html file — auto-discovered by
 * regex instead of a hand-maintained list, so a stub built from this
 * can't silently drift from the real page's markup the way a copy-pasted
 * id list could (add an id to the HTML and forget the test list, and the
 * old per-file approach would just throw "getElementById returned null"
 * confusingly deep in application code instead of here).
 */
function extractElementIds(htmlFileName) {
  const html = readPublicFile(htmlFileName);
  const ids = new Set();
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) ids.add(match[1]);
  return [...ids];
}

function readPublicFile(relPath) {
  return fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf8');
}

// A bare boolean attribute (`hidden`, `disabled`, `checked`) in the real
// markup is meaningful initial state a page's own scripts often never set
// in JS at all — they just rely on it already being there (e.g. the
// download-history list starts `hidden` in index.html, and nothing in
// app.js sets that on load, only on later toggles). Regex-matched against
// just this one id's opening tag rather than a real HTML parser — good
// enough for this project's own hand-written markup, not general-purpose.
function extractInitialBooleanAttrs(html, id) {
  const tagMatch = html.match(new RegExp(`<[a-zA-Z0-9]+[^>]*\\sid="${id}"[^>]*>`));
  const tag = tagMatch ? tagMatch[0] : '';
  return {
    hidden: /[\s"]hidden(?=[\s>=])/.test(tag),
    disabled: /[\s"]disabled(?=[\s>=])/.test(tag),
    checked: /[\s"]checked(?=[\s>=])/.test(tag),
  };
}

/**
 * A stub DOM element covering the surface public/*.js's DOM-manipulation
 * code actually exercises (classList, appendChild/append/replaceChildren,
 * addEventListener + a synthetic fireEvent() to actually exercise a
 * registered handler, setAttribute/getAttribute) — not a full DOM
 * implementation, just enough that a test can drive real UI code through
 * its real click/change handlers instead of calling internal functions
 * directly.
 */
function makeElement(id, tagName) {
  const listeners = {};
  let innerHTMLValue = '';
  const el = {
    id,
    tagName,
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    // A real setter, not a plain field — this codebase only ever uses
    // `.innerHTML = ""` to clear a container before rebuilding it via
    // appendChild (grep confirms every other real assignment is a
    // terminal leaf value, like an icon glyph, never re-queried as
    // DOM afterward), so clearing `.children` here is enough to match
    // real behavior without a real HTML parser. Without this, a
    // second render() call appending fresh rows onto an
    // `.innerHTML = ""`-ed list would leave the *previous* render's
    // rows still sitting in `.children` alongside the new ones.
    get innerHTML() {
      return innerHTMLValue;
    },
    set innerHTML(value) {
      innerHTMLValue = value;
      for (const child of el.children) child.parentNode = null;
      el.children = [];
    },
    textContent: '',
    className: '',
    children: [],
    dataset: {},
    style: {},
    attributes: {},
    classList: {
      _set: new Set(),
      add(...names) {
        names.forEach((n) => this._set.add(n));
      },
      remove(...names) {
        names.forEach((n) => this._set.delete(n));
      },
      toggle(name, force) {
        const has = this._set.has(name);
        const next = force === undefined ? !has : force;
        if (next) this._set.add(name);
        else this._set.delete(name);
        return next;
      },
      contains(name) {
        return this._set.has(name);
      },
    },
    setAttribute(name, value) {
      el.attributes[name] = String(value);
    },
    getAttribute(name) {
      return name in el.attributes ? el.attributes[name] : null;
    },
    removeAttribute(name) {
      delete el.attributes[name];
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((node) => {
        if (node && typeof node === 'object') node.parentNode = el;
      });
      el.children.push(...nodes);
    },
    // Real Node.insertBefore semantics: a falsy referenceNode appends at
    // the end, same as passing null in a real DOM — photos-tab.js's
    // virtualized grid relies on that fallback (mountMediaRow's
    // insertBefore defaults to the bottom spacer, but a row with no
    // higher-indexed mounted neighbor yet resolves to `undefined` there).
    insertBefore(node, referenceNode) {
      node.parentNode = el;
      if (!referenceNode) {
        el.children.push(node);
        return node;
      }
      const index = el.children.indexOf(referenceNode);
      el.children.splice(index === -1 ? el.children.length : index, 0, node);
      return node;
    },
    prepend(...nodes) {
      nodes.forEach((node) => {
        if (node && typeof node === 'object') node.parentNode = el;
      });
      el.children.unshift(...nodes);
    },
    replaceChildren(...nodes) {
      el.children = nodes;
    },
    remove() {
      if (!el.parentNode) return;
      el.parentNode.children = el.parentNode.children.filter((child) => child !== el);
      el.parentNode = null;
    },
    addEventListener(type, handler) {
      (listeners[type] = listeners[type] || []).push(handler);
    },
    removeEventListener(type, handler) {
      listeners[type] = (listeners[type] || []).filter((h) => h !== handler);
    },
    // Not a real DOM method — fires a synthetic event of `type`
    // (default 'click') through whatever the code under test
    // registered via addEventListener, so a test can simulate a real
    // user action instead of reaching into internal functions.
    fireEvent(type = 'click', eventProps = {}) {
      const event = {
        type,
        preventDefault() {},
        stopPropagation() {},
        target: el,
        ...eventProps,
      };
      for (const handler of listeners[type] || []) handler(event);
    },
    click() {
      el.fireEvent('click');
    },
    querySelector() {
      return null;
    },
    querySelectorAll(selector) {
      if (selector !== '.skeleton-card') return [];
      const matches = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (String(child.className).split(/\s+/).includes('skeleton-card')) matches.push(child);
          visit(child);
        }
      };
      visit(el);
      return matches;
    },
    closest() {
      return null;
    },
    focus() {},
    scrollIntoView() {},
    // Zero-rect is enough for photos-tab.js's virtualized grid — its scroll
    // math only needs `top` to exist (added to window.scrollY, which stays
    // 0 unless a test sets it), not a real measured layout.
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    },
    // Direct-child membership only (this stub tree never nests deeper than
    // one level in practice) — enough for ensureMediaSpacers()'s
    // already-attached check.
    contains(node) {
      return el.children.includes(node);
    },
  };
  // Just enough <video> surface for lightbox.js's play/pause dispatch
  // (Space/k) and its 'ended'-driven auto-advance — not a real media
  // element, nothing here actually plays anything.
  if (tagName === 'VIDEO') {
    el.paused = true;
    el.muted = false;
    el.play = () => {
      el.paused = false;
      return Promise.resolve();
    };
    el.pause = () => {
      el.paused = true;
    };
    el.load = () => {};
  }
  return el;
}

function makeStorage() {
  const store = {};
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      store[k] = String(v);
    },
    removeItem: (k) => {
      delete store[k];
    },
    clear: () => {
      for (const k of Object.keys(store)) delete store[k];
    },
  };
}

/**
 * Builds a vm sandbox whose `document.getElementById` covers every id
 * found in the real `htmlFileName` — plus a document/window/storage/
 * fetch/alert/confirm/prompt baseline good enough for common.js/app.js/
 * person.js/lightbox.js's top-level setup to run without throwing.
 * `overrides` merges over the baseline for anything a specific test needs
 * to control (most commonly `fetch` and `window.location.search`).
 */
function buildDomSandbox(htmlFileName, overrides = {}) {
  const html = readPublicFile(htmlFileName);
  const elements = {};
  for (const id of extractElementIds(htmlFileName)) {
    const el = makeElement(id);
    Object.assign(el, extractInitialBooleanAttrs(html, id));
    elements[id] = el;
  }

  // alert/confirm/prompt are real browser globals reachable both bare
  // (`confirm(...)`) and via `window.confirm(...)` — a real `window` IS
  // the global object, so the two are the same function. This vm
  // sandbox's `window` is a separate plain object though, so without
  // sharing these three references, overriding one path (e.g. a test's
  // top-level `overrides.confirm`) wouldn't affect the other, and
  // app.js's own `window.confirm(...)` calls would hit a `window` with
  // no confirm method at all otherwise.
  const alertFn = overrides.alert || (() => {});
  const confirmFn = overrides.confirm || (() => true);
  const promptFn = overrides.prompt || (() => null);

  // `window` is merged one level deep rather than replaced outright by
  // `overrides.window` — a test overriding just `location.search`
  // shouldn't have to also re-supply addEventListener/matchMedia (needed
  // by common.js's sidebar-toggle wiring, run at script-load time) just
  // to avoid losing them to a flat spread.
  const windowListeners = {};
  const window = {
    location: { search: '' },
    innerHeight: 800,
    scrollY: 0,
    addEventListener(type, handler) {
      (windowListeners[type] = windowListeners[type] || []).push(handler);
    },
    removeEventListener(type, handler) {
      windowListeners[type] = (windowListeners[type] || []).filter((h) => h !== handler);
    },
    dispatchEvent(event) {
      for (const handler of windowListeners[event.type] || []) handler(event);
      return true;
    },
    fireEvent(type, eventProps = {}) {
      const event = { type, preventDefault() {}, stopPropagation() {}, ...eventProps };
      for (const handler of windowListeners[type] || []) handler(event);
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    alert: alertFn,
    confirm: confirmFn,
    prompt: promptFn,
    ...overrides.window,
  };

  // Real (not no-op) listener storage — lightbox.js/command-palette.js
  // both wire their keydown dispatch straight onto `document` at
  // script-load time (there's no exported handler to call directly), so
  // a test driving those needs `document.addEventListener` to actually
  // register and `fireEvent()` (same shape as makeElement's) to invoke
  // whatever got registered.
  const documentListeners = {};
  const sandbox = {
    console,
    document: {
      title: '',
      body: makeElement('body'),
      documentElement: makeElement('html'),
      activeElement: null,
      hidden: false,
      fullscreenElement: null,
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeElement(`<${tag}>`, tag.toUpperCase()),
      createDocumentFragment: () => makeElement('#fragment'),
      querySelector: () => null,
      querySelectorAll: () => [],
      exitFullscreen: () => Promise.resolve(),
      cookie: '',
      addEventListener(type, handler) {
        (documentListeners[type] = documentListeners[type] || []).push(handler);
      },
      removeEventListener(type, handler) {
        documentListeners[type] = (documentListeners[type] || []).filter((h) => h !== handler);
      },
      fireEvent(type, eventProps = {}) {
        const event = { type, preventDefault() {}, stopPropagation() {}, ...eventProps };
        for (const handler of documentListeners[type] || []) handler(event);
      },
    },
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    fetch: () => Promise.reject(new Error('fetch not stubbed for this test')),
    URLSearchParams,
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
    navigator: { platform: '', userAgent: '' },
    // app.js's "load more" infinite-scroll trigger — never fires here
    // (nothing to observe against without a real layout), but the
    // constructor itself must exist or its top-level `new
    // IntersectionObserver(...)` throws before any test code runs.
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    // No-op stubs, not the real timers — common.js's sidebar-jobs
    // polling (startSidebarJobsPolling) fires a real setInterval at
    // script-load time, and wiring the real global here left an
    // uncleared interval running against this sandbox forever, hanging
    // the whole test process. Nothing under test here depends on a
    // timer actually firing — `flush()` below only needs to drain
    // microtasks (real setImmediate, on the Node side, not this
    // sandbox's), not wall-clock timers.
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    alert: alertFn,
    confirm: confirmFn,
    prompt: promptFn,
    ...overrides,
    window,
  };
  vm.createContext(sandbox);
  return { sandbox, elements };
}

/**
 * Runs real public/*.js source files against `sandbox`, in the given
 * order — the same sequential <script> loading the real HTML page does
 * (pass them in that order). Each script's top-level function/const
 * declarations land in the shared sandbox, so a later script — and the
 * test itself, via `sandbox.<name>` — can see what an earlier one
 * declared, matching how a browser's separate <script> tags share one
 * global scope.
 */
function loadScripts(sandbox, ...relativePaths) {
  if (
    !relativePaths.includes('sidebar.js') &&
    relativePaths.some((file) => ['app.js', 'person.js'].includes(file))
  ) {
    const position = relativePaths.indexOf('common.js');
    if (position >= 0) relativePaths.splice(position + 1, 0, 'sidebar.js');
  }
  for (const relPath of relativePaths) {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, relPath), 'utf8');
    vm.runInContext(src, sandbox, { filename: relPath });
  }
}

/**
 * A `fetch` stub for `buildDomSandbox()`'s `fetch` override, built around
 * holding specific requests open (to test a stale-response race) while
 * everything else resolves/rejects normally. Only URLs passed in
 * `controlledUrls` get queued — a test can then resolve/reject/inspect
 * each pending call to that URL independently and out of order, which is
 * the whole point of a stale-request-guard test. Any other URL rejects
 * immediately: app.js/person.js's page-load sequence fires several fetches
 * a test controlling just one endpoint doesn't care about, and each of
 * those is already wrapped in its own try/catch that treats a failure as
 * "nothing to show" — without this default, an uncontrolled URL would
 * hang forever instead, and since most of those calls are awaited in
 * sequence during page init, that would block the very call a test is
 * trying to reach.
 */
function createFetchController(controlledUrls = []) {
  const controlled = new Set(controlledUrls);
  const pending = {};

  function fetchStub(url) {
    if (!controlled.has(url)) {
      return Promise.reject(new Error(`fetch not stubbed for ${url}`));
    }
    return new Promise((resolve, reject) => {
      (pending[url] = pending[url] || []).push({ resolve, reject });
    });
  }
  function resolveFetch(url, body) {
    const next = (pending[url] || []).shift();
    if (!next) throw new Error(`no pending fetch for ${url}`);
    next.resolve({ ok: true, status: 200, json: async () => body });
  }
  function rejectFetch(url, err) {
    const next = (pending[url] || []).shift();
    if (!next) throw new Error(`no pending fetch for ${url}`);
    next.reject(err);
  }
  // Resolves the `index`-th still-pending call to `url` (0 = oldest,
  // registration order) instead of always the oldest — lets a test
  // resolve two overlapping in-flight calls to the same URL out of
  // order. Removes the settled entry via splice (not a null hole left
  // in place) so a later plain resolveFetch()/rejectFetch() — which
  // shift() the front of the same array — don't wrongly hit a stale
  // null and report "no pending fetch" while a real entry still sits
  // behind it. Settle indices high-to-low within one test (as every
  // current caller does — the newer/fresher call first, then the
  // stale one) so an earlier removal doesn't shift a not-yet-settled
  // entry out from under a later index-based call.
  function resolveFetchAt(url, index, body) {
    const queue = pending[url] || [];
    const next = queue[index];
    if (!next) throw new Error(`no pending fetch at index ${index} for ${url}`);
    queue.splice(index, 1);
    next.resolve({ ok: true, status: 200, json: async () => body });
  }
  function rejectFetchAt(url, index, err) {
    const queue = pending[url] || [];
    const next = queue[index];
    if (!next) throw new Error(`no pending fetch at index ${index} for ${url}`);
    queue.splice(index, 1);
    next.reject(err);
  }

  return { fetchStub, resolveFetch, rejectFetch, resolveFetchAt, rejectFetchAt };
}

module.exports = {
  extractElementIds,
  makeElement,
  makeStorage,
  buildDomSandbox,
  loadScripts,
  createFetchController,
};
