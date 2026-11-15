'use strict';
/* global fetchJson */

(() => {
  const queryForm = document.getElementById('reverse-query-form');
  const sourceForm = document.getElementById('reverse-source-form');
  const queryStatus = document.getElementById('reverse-query-status');
  const sourceStatus = document.getElementById('reverse-source-status');
  const results = document.getElementById('reverse-results');
  const sources = document.getElementById('reverse-sources');
  const panel = document.getElementById('reverse-sources-panel');

  function sourceLink(url) {
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol))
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
    item.append(sourceLink(match.sourceUrl));
    const context = document.createElement('p');
    context.textContent = [match.context?.caption, match.context?.postedAt]
      .filter(Boolean)
      .join(' · ');
    item.append(context);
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
    item.append(details);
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
  queryForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = queryForm.querySelector('button[type="submit"]');
    button.disabled = true;
    results.replaceChildren();
    queryStatus.textContent = 'Searching…';
    try {
      const data = await fetchJson('/api/media/reverse-search', {
        method: 'POST',
        body: new FormData(queryForm),
      });
      data.matches.forEach((match) => results.append(describeMatch(match)));
      queryStatus.textContent = data.matches.length
        ? `${data.matches.length} matches found.`
        : 'No matches found.';
    } catch (error) {
      queryStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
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
