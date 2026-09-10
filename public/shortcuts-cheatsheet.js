'use strict';

// "?" opens a static reference of every keyboard shortcut this app has —
// they're scattered across app.js/person.js/lightbox.js/command-palette.js,
// each documented only in its own file's comments, so a user had no way to
// discover any of them short of reading source. Built once, lazily, like
// lightbox.js's/command-palette.js's own root — same pattern, appended to
// <body> on first use. Content is static (no fetch), so unlike those two
// this never needs to re-render after open().

(function () {
    // Kept in one place so adding a new shortcut elsewhere means updating
    // one list here, not hunting down every keydown handler's own comment.
    // Sections roughly match where each set of keys is actually live.
    const SECTIONS = [
        {
            title: 'Anywhere',
            rows: [
                ['Ctrl/⌘ K', 'Open the command palette'],
                ['/', 'Focus the current tab’s search box'],
                ['?', 'Show this cheatsheet'],
            ],
        },
        {
            title: 'Media viewer (lightbox)',
            rows: [
                ['Esc', 'Close'],
                ['←/→ or p/n', 'Previous / next file'],
                ['Space/k', 'Play / pause (video)'],
                ['f', 'Toggle favorite'],
                ['i', 'Toggle the details panel'],
                ['d', 'Delete the current file'],
            ],
        },
        {
            title: 'Overview tab',
            rows: [
                ['←/→ or p/n', 'Previous / next file'],
                ['Space/k', 'Play / pause'],
                ['m', 'Mute / unmute'],
                ['s', 'Shuffle'],
            ],
        },
        {
            title: 'Command palette',
            rows: [
                ['↑/↓', 'Move selection'],
                ['Enter', 'Go to the selected result'],
                ['Esc', 'Close'],
            ],
        },
        {
            title: 'Person page — reviewing faces',
            rows: [
                ['←/→ or j/k', 'Move focus between faces'],
                ['x', 'Queue / unqueue the focused face for removal'],
                ['m', 'Jump to its "Move to…" field'],
                ['Enter', 'Confirm the pending removals'],
                ['Esc', 'Cancel the pending removals'],
            ],
        },
    ];

    let root = null;

    function build() {
        if (root) return;

        root = document.createElement('div');
        root.className = 'shortcuts-cheatsheet';
        root.hidden = true;
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-label', 'Keyboard shortcuts');

        const box = document.createElement('div');
        box.className = 'shortcuts-cheatsheet-box';
        box.addEventListener('click', (e) => e.stopPropagation());

        const heading = document.createElement('h2');
        heading.className = 'shortcuts-cheatsheet-title';
        heading.textContent = 'Keyboard shortcuts';
        box.appendChild(heading);

        for (const section of SECTIONS) {
            const sectionEl = document.createElement('div');
            sectionEl.className = 'shortcuts-section';
            const sectionTitle = document.createElement('div');
            sectionTitle.className = 'shortcuts-section-title';
            sectionTitle.textContent = section.title;
            sectionEl.appendChild(sectionTitle);
            for (const [key, description] of section.rows) {
                const row = document.createElement('div');
                row.className = 'shortcuts-row';
                const kbd = document.createElement('kbd');
                kbd.className = 'shortcuts-key';
                kbd.textContent = key;
                const desc = document.createElement('span');
                desc.textContent = description;
                row.append(kbd, desc);
                sectionEl.appendChild(row);
            }
            box.appendChild(sectionEl);
        }

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'shortcuts-cheatsheet-close';
        closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', close);
        box.appendChild(closeBtn);

        root.appendChild(box);
        document.body.appendChild(root);
        root.addEventListener('click', close);
    }

    function open() {
        build();
        root.hidden = false;
    }

    function close() {
        if (!root || root.hidden) return;
        root.hidden = true;
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && root && !root.hidden) {
            close();
            return;
        }
        // isTypingTarget (common.js) guards a literal "?" typed into a real
        // text field the same way every other single-key shortcut here
        // does — Shift+/ on a US layout, but e.key normalizes that to "?"
        // regardless of layout/shift state, so this doesn't need its own
        // Shift check.
        if (e.key === '?' && !isTypingTarget(document.activeElement)) {
            e.preventDefault();
            open();
        }
    });
})();
