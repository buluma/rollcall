'use strict';
/* exported confirmPersonMerge */
/* global fetchJson */

// Shared by person cards, duplicate suggestions, bulk review and person pages.
async function confirmPersonMerge(sourceIds, targetId) {
  if (document.querySelector('dialog.merge-preview')) return false;
  const ids = [...new Set(sourceIds)];
  if (!ids.length || ids.includes(targetId)) throw new Error('Choose a different merge target.');
  const dialog = document.createElement('dialog');
  dialog.className = 'merge-preview';
  const heading = document.createElement('h2');
  heading.id = 'merge-preview-title';
  heading.textContent = 'Preview person merge';
  dialog.setAttribute('aria-labelledby', heading.id);
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Loading faces and merge impact…';
  const people = document.createElement('div');
  people.className = 'merge-preview-people';
  const actions = document.createElement('div');
  actions.className = 'merge-preview-actions';
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  const confirm = document.createElement('button');
  confirm.textContent = 'Confirm merge';
  confirm.disabled = true;
  actions.append(cancel, confirm);
  dialog.append(heading, status, people, actions);
  document.body.appendChild(dialog);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(result);
    };
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.showModal();
    cancel.focus();
    Promise.all(
      [targetId, ...ids].map((id) =>
        fetchJson(`/api/media/persons/${encodeURIComponent(id)}?limit=1`),
      ),
    )
      .then(([target, ...sources]) => {
        if (settled) return;
        for (const [index, person] of [target, ...sources].entries()) {
          const section = document.createElement('section');
          const title = document.createElement('h3');
          title.textContent = `${index === 0 ? 'Keep' : 'Merge into target'}: ${person.name || person.id}`;
          const counts = document.createElement('p');
          counts.textContent = `${person.faces.length} faces · ${person.total} media items`;
          const faces = document.createElement('div');
          faces.className = 'merge-preview-faces';
          for (const face of person.faces.slice(0, 12)) {
            if (!face.cropUrl) continue;
            const image = document.createElement('img');
            image.src = face.cropUrl;
            image.alt = `Face from ${person.name || person.id}`;
            image.loading = 'lazy';
            faces.appendChild(image);
          }
          if (!faces.children.length && person.faceUrl) {
            const image = document.createElement('img');
            image.src = person.faceUrl;
            image.alt = person.name || person.id;
            faces.appendChild(image);
          }
          if (person.faces.length > 12) {
            const more = document.createElement('p');
            more.textContent = `Showing 12 of ${person.faces.length} faces.`;
            section.appendChild(more);
          }
          section.prepend(title, counts, faces);
          people.appendChild(section);
        }
        const faceCount = [target, ...sources].reduce(
          (sum, person) => sum + person.faces.length,
          0,
        );
        status.textContent = `${sources.length} source ${sources.length === 1 ? 'person will' : 'people will'} be removed. ${target.name || target.id} will keep its name and identity, receive their faces (${faceCount} total), and combine media links without deleting files. Favorites carry over; the cover may change unless pinned. This cannot be undone.`;
        confirm.disabled = false;
      })
      .catch((error) => {
        if (!settled)
          status.textContent = `Could not load preview: ${error.message}. Cancel and try again.`;
      });
  });
}
