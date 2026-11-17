'use strict';
/* global fetchJson, getStoredToken */

(() => {
  const queryForm = document.getElementById('reverse-query-form');
  const sourceForm = document.getElementById('reverse-source-form');
  const queryStatus = document.getElementById('reverse-query-status');
  const sourceStatus = document.getElementById('reverse-source-status');
  const results = document.getElementById('reverse-results');
  const sources = document.getElementById('reverse-sources');
  const panel = document.getElementById('reverse-sources-panel');
  let searchRevision = 0;

  window.addEventListener('rollcall-vault-locked', () => {
    searchRevision++;
    results.replaceChildren();
    queryStatus.textContent = '';
    queryForm.querySelector('button[type="submit"]').disabled = false;
  });

  function sourceLink(url) {
    try {
      const parsed = new URL(url, window.location.origin);
      if (!['http:', 'https:'].includes(parsed.protocol))
        return document.createTextNode('Invalid source link');
      if (
        url.startsWith('/') &&
        (parsed.origin !== window.location.origin || !parsed.pathname.startsWith('/media-files/'))
      )
        return document.createTextNode('Invalid source link');
      const link = document.createElement('a');
      link.href = parsed.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = parsed.href;
      return link;
    } catch {
      return document.createTextNode('Invalid source link');
    }
  }

  function describeMatch(match) {
    const item = document.createElement('article');
    item.className = 'reverse-result';
    if (
      typeof match.mediaUrl === 'string' &&
      match.mediaUrl.startsWith('/media-files/') &&
      ['image', 'video'].includes(match.mediaType)
    ) {
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'reverse-result-preview';
      preview.setAttribute('aria-label', `Open matched ${match.mediaType}`);
      const thumbnail = document.createElement('img');
      thumbnail.src = match.mediaUrl.replace(/^\/media-files\//, '/api/media/thumb/');
      thumbnail.alt = '';
      thumbnail.loading = 'lazy';
      preview.append(thumbnail);
      if (match.mediaType === 'video') {
        const badge = document.createElement('span');
        badge.className = 'reverse-video-badge';
        badge.textContent = '▶ Video';
        preview.append(badge);
      }
      preview.addEventListener('click', () => {
        window.openLightbox(
          [{ url: match.mediaUrl, type: match.mediaType, sourceUrl: match.sourceUrl }],
          0,
        );
      });
      item.append(preview);
    }
    const content = document.createElement('div');
    content.className = 'reverse-result-details';
    content.append(sourceLink(match.sourceUrl));
    const context = document.createElement('p');
    context.textContent = [match.context?.caption, match.context?.postedAt]
      .filter(Boolean)
      .join(' · ');
    content.append(context);
    const details = document.createElement('ul');
    for (const evidence of match.evidence || []) {
      const line = document.createElement('li');
      const label =
        evidence.kind === 'exact'
          ? 'Exact file match'
          : evidence.kind === 'face'
            ? 'Possible face match'
            : 'Visual similarity';
      const region = evidence.region;
      const location = region
        ? `; matched region x ${region.x}, y ${region.y}, ${region.w} × ${region.h}`
        : '';
      line.textContent = `${label}: ${Math.round(evidence.score * 100)}% similarity${location}`;
      details.append(line);
    }
    content.append(details);
    item.append(content);
    return item;
  }

  async function loadSources() {
    const data = await fetchJson('/api/media/reverse-search/sources');
    sources.replaceChildren();
    if (!data.sources.length) {
      sources.textContent = 'No authorized images indexed yet.';
      return;
    }
    for (const source of data.sources) {
      const row = document.createElement('div');
      row.className = 'reverse-result';
      row.append(sourceLink(source.sourceUrl));
      const caption = document.createElement('p');
      caption.textContent = source.context?.caption || '';
      row.append(caption);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Revoke and remove';
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
          await fetchJson('/api/media/reverse-search/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sourceUrl: source.sourceUrl }),
          });
          searchRevision++;
          results.replaceChildren();
          queryStatus.textContent = '';
          await loadSources();
          sourceStatus.textContent = 'Authorization revoked and image removed from the index.';
        } catch (error) {
          sourceStatus.textContent = error.message;
          remove.disabled = false;
        }
      });
      row.append(remove);
      sources.append(row);
    }
  }

  panel.addEventListener('toggle', () => {
    if (panel.open)
      loadSources().catch((error) => {
        sourceStatus.textContent = error.message;
      });
  });
  async function runSearch(body, revision = ++searchRevision) {
    const button = queryForm.querySelector('button[type="submit"]');
    button.disabled = true;
    results.replaceChildren();
    queryStatus.textContent = 'Searching…';
    try {
      const data = await fetchJson('/api/media/reverse-search', {
        method: 'POST',
        body,
      });
      if (revision !== searchRevision) return;
      data.matches.forEach((match) => results.append(describeMatch(match)));
      queryStatus.textContent = data.matches.length
        ? `${data.matches.length} matches found.`
        : data.indexedCount === 0
          ? 'No images are indexed yet. Add an authorized image under Manage authorized images.'
          : 'No matches found.';
      if (data.skippedCount)
        queryStatus.textContent += ` ${data.skippedCount} library items could not be searched.`;
    } catch (error) {
      if (revision === searchRevision) queryStatus.textContent = error.message;
    } finally {
      if (revision === searchRevision) button.disabled = false;
    }
  }
  queryForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void runSearch(new FormData(queryForm));
  });
  window.searchLibraryImage = async (file) => {
    const revision = ++searchRevision;
    try {
      window.sessionStorage.setItem('rollcall-reverse-search-media', file.url);
    } catch {
      // The legacy search still works when storage is unavailable.
    }
    await window.switchTab('duplicates');
    if (revision !== searchRevision) return;
    results.replaceChildren();
    queryStatus.textContent = 'Loading image…';
    try {
      const headers = {};
      const token = getStoredToken();
      if (token) headers['X-Indexer-Token'] = token;
      const response = await fetch(file.url, { headers, credentials: 'same-origin' });
      if (!response.ok) throw new Error(`Unable to load image (HTTP ${response.status}).`);
      if (revision !== searchRevision) return;
      const body = new FormData();
      body.append('image', await response.blob(), 'library-image');
      if (queryForm.elements.namedItem('includeFaces').checked) body.append('includeFaces', 'true');
      if (revision === searchRevision) await runSearch(body, revision);
    } catch (error) {
      if (revision === searchRevision) queryStatus.textContent = error.message;
    }
  };
  sourceForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = sourceForm.querySelector('button[type="submit"]');
    button.disabled = true;
    sourceStatus.textContent = 'Indexing…';
    try {
      await fetchJson('/api/media/reverse-search/sources', {
        method: 'POST',
        body: new FormData(sourceForm),
      });
      sourceForm.reset();
      await loadSources();
      sourceStatus.textContent = 'Image added to the index.';
    } catch (error) {
      sourceStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
})();
