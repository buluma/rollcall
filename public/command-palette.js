'use strict';

// Cmd/Ctrl+K command palette, shared by index.html and person.html (like
// lightbox.js) — jump straight to a person, a tag, or a tab from wherever
// you are, instead of clicking back to the sidebar first. On index.html
// (where app.js's switchTab/setTagFilterTo exist as globals) activating a
// result updates the page in place; from person.html — or any future page
// without those — it falls back to a full navigation, using the ?tab=/
// ?tag= URL params app.js already reads on init.
//
// Built once, lazily, like lightbox.js's root. Kept intentionally simple:
// no fuzzy scoring, just case-insensitive substring matching against a
// short static command list plus two small already-existing endpoints
// (persons-names, tags) — no new backend surface needed.

(function () {
    const STATIC_COMMANDS = [
        { label: 'Go to People', tab: 'people' },
        { label: 'Go to Review', tab: 'review' },
        { label: 'Go to Library', tab: 'photos' },
        { label: 'Go to Albums', tab: 'albums' },
        { label: 'Go to Favorites', tab: 'favorites' },
        { label: 'Go to Duplicates', tab: 'duplicates' },
        { label: 'Go to Following', tab: 'following' },
        { label: 'Go to Overview', tab: 'overview' },
    ];
    const MAX_PER_SECTION = 8;

    let root = null;
    let input = null;
    let resultsEl = null;
    let results = []; // flat list of { label, sublabel, action } currently rendered
    let itemEls = []; // one <button> per entry in `results`, same order — resultsEl
    // also holds section-heading <div>s interspersed, so this (not
    // resultsEl.children) is what activeIndex actually indexes into.
    let activeIndex = -1;
    let previouslyFocused = null;
    let requestToken = 0; // guards against a slow fetch landing after a newer query
    let dataPromise = null; // persons-names + tags, fetched once per open() and reused across keystrokes
    let nextItemId = 0;

    function build() {
        if (root) return;

        root = document.createElement('div');
        root.className = 'command-palette';
        root.hidden = true;
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-label', 'Command palette');

        const box = document.createElement('div');
        box.className = 'command-palette-box';
        // Clicks inside the box shouldn't bubble to the backdrop closer below.
        box.addEventListener('click', (e) => e.stopPropagation());

        input = document.createElement('input');
        input.type = 'text';
        input.className = 'command-palette-input';
        input.placeholder = 'Jump to a person, tag, or tab…';
        input.setAttribute('aria-label', 'Command palette search');
        input.addEventListener('input', () => search(input.value));

        resultsEl = document.createElement('div');
        resultsEl.className = 'command-palette-results';
        resultsEl.setAttribute('role', 'listbox');

        box.append(input, resultsEl);
        root.appendChild(box);
        document.body.appendChild(root);

        root.addEventListener('click', close);
        input.addEventListener('keydown', onInputKeydown);
    }

    function onGlobalKeydown(e) {
        const key = e.key.toLowerCase();
        if ((e.metaKey || e.ctrlKey) && key === 'k') {
            e.preventDefault();
            if (root && !root.hidden) close();
            else open();
            return;
        }
        if (e.key === 'Escape' && root && !root.hidden) close();
    }

    function onInputKeydown(e) {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(activeIndex + 1);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(activeIndex - 1);
        } else if (e.key === 'Enter') {
            e.preventDefault();
            if (results[activeIndex]) results[activeIndex].action();
        } else if (e.key === 'Tab') {
            // Only the input is ever a Tab stop — result rows are activated
            // via arrow keys/click/Enter, not Tab — so this just keeps
            // focus from leaving the dialog into the page behind it.
            e.preventDefault();
        }
    }

    function setActive(index) {
        if (!results.length) {
            activeIndex = -1;
            input.removeAttribute('aria-activedescendant');
            return;
        }
        activeIndex = (index + results.length) % results.length;
        itemEls.forEach((el, i) => {
            el.classList.toggle('active', i === activeIndex);
            el.setAttribute('aria-selected', String(i === activeIndex));
        });
        itemEls[activeIndex]?.scrollIntoView({ block: 'nearest' });
        input.setAttribute('aria-activedescendant', itemEls[activeIndex].id);
    }

    function addSection(title, items) {
        if (!items.length) return;
        const heading = document.createElement('div');
        heading.className = 'command-palette-section';
        heading.textContent = title;
        resultsEl.appendChild(heading);
        for (const item of items) {
            const row = document.createElement('button');
            row.type = 'button';
            row.id = `command-palette-item-${nextItemId++}`;
            row.setAttribute('role', 'option');
            row.className = 'command-palette-item';
            const label = document.createElement('span');
            label.textContent = item.label;
            row.appendChild(label);
            if (item.sublabel) {
                const sub = document.createElement('span');
                sub.className = 'command-palette-sublabel';
                sub.textContent = item.sublabel;
                row.appendChild(sub);
            }
            const thisIndex = results.length;
            row.addEventListener('mouseenter', () => setActive(thisIndex));
            row.addEventListener('click', () => item.action());
            resultsEl.appendChild(row);
            results.push(item);
            itemEls.push(row);
        }
    }

    async function search(query) {
        const token = ++requestToken;
        const q = query.trim().toLowerCase();
        results = [];
        itemEls = [];
        resultsEl.innerHTML = '';

        const commandMatches = STATIC_COMMANDS.filter((c) => c.label.toLowerCase().includes(q)).map(
            (c) => ({
                label: c.label,
                action: () => {
                    close();
                    if (typeof window.switchTab === 'function') window.switchTab(c.tab);
                    else window.location.href = `/?tab=${encodeURIComponent(c.tab)}`;
                },
            }),
        );

        let personMatches = [];
        let tagMatches = [];
        if (q) {
            try {
                // Fetched once per open() (see `dataPromise`) and reused for
                // every keystroke in this session, rather than re-hitting
                // both endpoints on every character typed.
                if (!dataPromise) {
                    dataPromise = Promise.all([
                        fetchJson('/api/media/persons-names'),
                        fetchJson('/api/media/tags'),
                    ]);
                }
                const [personsData, tagsData] = await dataPromise;
                if (token !== requestToken) return; // a newer keystroke already won
                personMatches = (personsData.persons || [])
                    .filter((p) => p.name && p.name.toLowerCase().includes(q))
                    .slice(0, MAX_PER_SECTION)
                    .map((p) => ({
                        label: p.name,
                        sublabel: 'Person',
                        action: () => {
                            close();
                            window.location.href = `/person.html?id=${encodeURIComponent(p.id)}`;
                        },
                    }));
                tagMatches = (tagsData.tags || [])
                    .filter((t) => t.tag && t.tag.toLowerCase().includes(q))
                    .slice(0, MAX_PER_SECTION)
                    .map((t) => ({
                        label: t.tag,
                        sublabel: `${t.count} file${t.count === 1 ? '' : 's'}`,
                        action: () => {
                            close();
                            if (
                                typeof window.switchTab === 'function' &&
                                typeof window.setTagFilterTo === 'function'
                            ) {
                                window.switchTab('photos');
                                // Idempotent set, not app.js's toggling
                                // setTagFilter — picking the same tag from
                                // the palette twice should never clear it.
                                window.setTagFilterTo(t.tag);
                            } else {
                                window.location.href = `/?tab=photos&tag=${encodeURIComponent(t.tag)}`;
                            }
                        },
                    }));
            } catch {
                // Search-as-you-type over a flaky connection just shows
                // whatever matched locally (the static commands) — no
                // error UI for a background lookup the user didn't
                // explicitly submit. Clear the cache so the next keystroke
                // retries instead of permanently caching a transient failure.
                dataPromise = null;
            }
        }

        if (token !== requestToken) return;
        addSection('Go to', commandMatches);
        addSection('People', personMatches);
        addSection('Tags', tagMatches);
        if (!results.length) {
            const empty = document.createElement('div');
            empty.className = 'command-palette-empty';
            empty.textContent = q ? 'No matches.' : 'Type to search…';
            resultsEl.appendChild(empty);
        }
        setActive(results.length ? 0 : -1);
    }

    function open() {
        build();
        previouslyFocused = document.activeElement;
        root.hidden = false;
        input.value = '';
        dataPromise = null; // fresh persons/tags for this session, not last time's
        search('');
        input.focus();
    }

    function close() {
        if (!root || root.hidden) return;
        root.hidden = true;
        previouslyFocused?.focus?.();
    }

    document.addEventListener('keydown', onGlobalKeydown);
    // Optional mouse affordance — the sidebar's "Search…" button, present on
    // both index.html and person.html. Cmd/Ctrl+K works without it; this is
    // purely for discoverability, so it's queried defensively rather than
    // assumed present.
    document.getElementById('command-palette-trigger')?.addEventListener('click', open);
    // The actual shortcut is Cmd+K on Mac, Ctrl+K everywhere else (see
    // onGlobalKeydown's `e.metaKey || e.ctrlKey`) — the hint text matches
    // whichever one this platform actually has, instead of always showing
    // ⌘K to Windows/Linux users. navigator.platform is deprecated but still
    // the simplest cross-browser Mac check; userAgentData isn't available
    // in every browser this needs to support.
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || '');
    const hint = document.getElementById('command-palette-shortcut-hint');
    if (hint) hint.textContent = isMac ? '⌘K' : 'Ctrl+K';
})();
