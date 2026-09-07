'use strict';
/* exported getStoredToken, setStoredToken, fetchJson, resyncStoredToken */

// Shared auth/fetch helpers used by both app.js (persons/media grid) and
// person.js (single-person detail page) — kept in one place so the token
// storage/cookie-sync/401-prompt behavior can't drift between the two pages.
// Loaded as a plain <script> before app.js/person.js (see index.html and
// person.html) — these are consumed as implicit globals, not exports.

function getStoredToken() {
    try {
        return localStorage.getItem('indexerToken') || '';
    } catch {
        return '';
    }
}

function setStoredToken(token) {
    try {
        localStorage.setItem('indexerToken', token);
    } catch {
        // ignore — token just won't persist across reloads
    }
    // fetch() calls attach X-Indexer-Token themselves, but plain <img>/
    // <video src> requests can't carry a custom header — a same-origin
    // cookie is what lets those authenticate too. Never put the token in a
    // query string (it'd end up in logs/history); SameSite=Strict keeps it
    // off cross-site requests. No Secure flag: this server is plain HTTP by
    // design (Tailscale is the trust boundary, not TLS — see server.js).
    try {
        document.cookie = `indexer_token=${encodeURIComponent(token)}; path=/; SameSite=Strict`;
    } catch {
        // ignore — img/video previews just won't authenticate
    }
}

async function fetchJson(url, options = {}, retrying = false) {
    const headers = { ...(options.headers || {}) };
    const token = getStoredToken();
    if (token) headers['X-Indexer-Token'] = token;

    const res = await fetch(url, { ...options, headers });

    if (res.status === 401 && !retrying) {
        const entered = prompt('Indexer requires an auth token (X-Indexer-Token). Enter it:');
        if (entered) {
            setStoredToken(entered);
            return fetchJson(url, options, true);
        }
    }

    let body = null;
    try {
        body = await res.json();
    } catch {
        // no body
    }
    if (!res.ok) {
        throw new Error(body?.error || `HTTP ${res.status}`);
    }
    return body;
}

// Re-syncs the auth cookie from a token saved in an earlier session, before
// any face-crop/media <img>/<video> tags render — otherwise they'd 401
// silently (broken thumbnails) until the next prompt. Call once at the top
// of each page's init.
function resyncStoredToken() {
    const savedToken = getStoredToken();
    if (savedToken) setStoredToken(savedToken);
}
