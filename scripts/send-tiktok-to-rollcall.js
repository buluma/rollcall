// ==UserScript==
// @name         Send TikTok to Rollcall
// @namespace    http://tampermonkey.net/
// @version      2026-10-25.1
// @description  Send the current TikTok post to Rollcall for download
// @author       You
// @match        https://www.tiktok.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=tiktok.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      rollcall.opsio.space
// ==/UserScript==

(function() {
    'use strict';

    const endpoint = 'https://rollcall.opsio.space/tiktok/download';
    // INDEXER_AUTH_TOKEN lives in Tampermonkey storage, set via the "Set Rollcall token" menu item
    const tokenKey = 'indexerToken';
    const requestTimeoutMs = 120000;

    GM_registerMenuCommand('Set Rollcall token', () => {
        const value = prompt('Rollcall INDEXER_AUTH_TOKEN (leave blank to clear)');
        if (value !== null) GM_setValue(tokenKey, value.trim());
    });

    const defaultTitle = 'Download this TikTok post to Rollcall';
    const states = {
        idle: { bg: '#1769e0', text: 'Send TikTok URL' },
        warn: { bg: '#d97706', text: 'Open the post first' },
        busy: { bg: '#6b7280', text: 'Sending…' },
        ok:   { bg: '#16a34a', text: 'Sent to Rollcall' },
        fail: { bg: '#dc2626', text: 'Failed — try again' },
    };

    function asTikTokPostUrl(href) {
        try {
            const url = new URL(href, location.origin);

            if (!/(^|\.)tiktok\.com$/i.test(url.hostname)) return null;
            if (!/^\/@[^/]+\/(?:video|photo)\/\d+\/?$/.test(url.pathname)) return null;

            return `https://www.tiktok.com${url.pathname}`;
        } catch {
            return null;
        }
    }

    function getCurrentPostUrl() {
        // On a direct post page, the address bar contains the permalink.
        const directUrl = asTikTokPostUrl(location.href);
        if (directUrl) return directUrl;

        // On the feed, look for a post permalink near the playing video.
        const videos = [...document.querySelectorAll('video')]
            .filter(video => {
                const rect = video.getBoundingClientRect();
                return !video.paused &&
                    !video.ended &&
                    rect.width > 0 &&
                    rect.height > 0;
            });

        for (const video of videos) {
            const rect = video.getBoundingClientRect();
            const videoX = rect.left + rect.width / 2;
            const videoY = rect.top + rect.height / 2;

            let container = video.parentElement;

            for (let depth = 0; container && depth < 10; depth++, container = container.parentElement) {
                const links = [...container.querySelectorAll('a[href]')]
                    .map(link => ({
                        url: asTikTokPostUrl(link.href),
                        rect: link.getBoundingClientRect()
                    }))
                    .filter(link => link.url);

                if (links.length) {
                    links.sort((a, b) => {
                        const distance = linkRect =>
                            (linkRect.left + linkRect.width / 2 - videoX) ** 2 +
                            (linkRect.top + linkRect.height / 2 - videoY) ** 2;

                        return distance(a.rect) - distance(b.rect);
                    });

                    return links[0].url;
                }
            }
        }

        return null;
    }

    function addButton() {
        if (
            !document.documentElement ||
            document.getElementById('rollcall-send-button')
        ) {
            return;
        }

        const button = document.createElement('button');
        button.id = 'rollcall-send-button';
        button.type = 'button';
        button.style.cssText = [
            'all:initial',
            'position:fixed',
            'right:24px',
            'bottom:24px',
            'z-index:2147483647',
            'padding:12px 16px',
            'border:1px solid rgba(255,255,255,.25)',
            'border-radius:999px',
            'color:#fff',
            'font:600 14px/1.2 sans-serif',
            'box-shadow:0 2px 12px rgba(0,0,0,.4)',
            'cursor:pointer',
            'transition:background-color .15s ease'
        ].join(';');

        let resetTimer = null;

        function setState(name, titleOverride) {
            const state = states[name];
            button.dataset.state = name;
            button.style.backgroundColor = state.bg;
            button.textContent = state.text;
            button.title = titleOverride || defaultTitle;
            button.disabled = name === 'busy';
        }

        function scheduleReset(delayMs) {
            clearTimeout(resetTimer);
            resetTimer = setTimeout(() => setState('idle'), delayMs);
        }

        setState('idle');

        button.addEventListener('click', function() {
            const postUrl = getCurrentPostUrl();

            if (!postUrl) {
                setState('warn');
                scheduleReset(2500);
                return;
            }

            setState('busy');

            const headers = {
                'Content-Type': 'application/json'
            };

            const indexerToken = GM_getValue(tokenKey, '');
            if (indexerToken) {
                headers['X-Indexer-Token'] = indexerToken;
            }

            GM_xmlhttpRequest({
                method: 'POST',
                url: endpoint,
                headers,
                data: JSON.stringify({ url: postUrl }),
                timeout: requestTimeoutMs,

                onload: function(response) {
                    const ok = response.status >= 200 && response.status < 300;
                    const responseText = String(response.responseText || '');

                    setState(
                        ok ? 'ok' : 'fail',
                        ok
                            ? `Rollcall accepted: ${postUrl}`
                            : `Rollcall returned HTTP ${response.status}: ${responseText.slice(0, 200)}`
                    );
                    scheduleReset(2500);
                },

                onerror: function() {
                    setState('fail', 'Network error reaching Rollcall');
                    scheduleReset(2500);
                },

                ontimeout: function() {
                    setState(
                        'fail',
                        `No response from Rollcall within ${requestTimeoutMs / 1000}s`
                    );
                    scheduleReset(2500);
                }
            });
        });

        document.documentElement.appendChild(button);
    }

    addButton();

    new MutationObserver(addButton).observe(document.documentElement, {
        childList: true,
        subtree: true
    });
})();
