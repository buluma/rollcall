# SvelteKit web client

The new client lives in `web/` and runs as a separate Node process using SvelteKit's Node adapter. The existing `indexer` service remains responsible for the API, authentication, SQLite state, media files, indexing, downloads, and embeddable Express routes.

The Compose service publishes the web process on host port `8013`, reachable by the existing reverse proxy. The indexer remains on `8012`. The reverse proxy should send these backend paths to the indexer:

- `/health`
- `/api/*`
- `/tiktok/*`
- `/media-files/*`
- `/index.html`
- `/person.html`
- `/app.js`
- `/navigation.js`
- `/add-media.js`
- `/people-tab.js`
- `/photos-tab.js`
- `/inbox-tab.js`
- `/review-tab.js`
- `/maintenance-tab.js`
- `/duplicates-tab.js`
- `/reverse-search.js`
- `/favorites-tab.js`
- `/following-tab.js`
- `/albums-tab.js`
- `/overview-tab.js`
- `/common.js`
- `/merge-preview.js`
- `/sidebar.js`
- `/lightbox.js`
- `/person.js`
- `/command-palette.js`
- `/shortcuts-cheatsheet.js`

Send page routes and SvelteKit assets to the web service. Keep both services under the same public origin. This lets the browser retain the existing same-origin cookie and CSRF behavior without enabling cross-origin access. More specific backend routes must take precedence over the web fallback.

Keep `/index.html` and `/person.html` routed to the indexer for remaining legacy views and direct legacy links. The SvelteKit sidebar sends unported sections to `/index.html?tab=...`; SvelteKit People cards use the `/person/[id]` detail route. Legacy views continue linking to `/person.html` while they remain on the indexer.

The proxy configuration is maintained outside this repository. Production has made this switch: the page fallback goes to the web service on port `8013`, and the backend paths above go to the indexer on port `8012`. To roll back to the legacy UI, point the proxy's page fallback back at port `8012`; the indexer still serves `/` and the legacy pages, and no data or API change is involved.

## Local development

```bash
cd web
npm ci
npm run dev
```

`web/package-lock.json` is the only lockfile for the web client; the Docker image and CI both install with `npm ci`. Run `npm run check` for the Svelte type check that CI runs.

The page calls `/api/auth/status` on the same origin. For local UI development, run the indexer on port `8012`; the Vite dev server proxies API, TikTok, media, and health requests to it. Old `/index.html` and `/person.html` bookmarks redirect to the matching SvelteKit route (`web/src/lib/legacy-redirects.js`). Production routing is handled by the host reverse proxy.

## Production build

The web container is built independently from the indexer image:

```bash
docker compose build web
docker compose up -d web
```

The production Node server listens on port `3000` in its container. `/healthz` is a web-process liveness endpoint; `/health` remains the indexer's dependency-aware health check.

## Migration boundary

Keep the current `public/` pages available while replacing their UI areas incrementally in `web/src/routes/`. Do not move data access, authentication decisions, or media processing into SvelteKit. Every section now has a SvelteKit route and the proxy's page fallback has moved to port `8013`. No SvelteKit page loads the legacy scripts any more. Keep `/index.html`, `/person.html`, and the legacy scripts as explicit indexer routes only because the legacy pages remain the rollback path; retiring them is a separate step, and it removes that rollback.

## Media viewer

The media viewer is `web/src/lib/MediaViewer.svelte`, mounted once in the root layout. Pages open it with `openViewer(files, startIndex, options)` from `web/src/lib/media-viewer.svelte.js`; the arguments match the legacy `window.openLightbox`:

- `files`: the page's media list (`[{ url, type, ... }]`). The viewer works on its own copy.
- `options.favorite`: `{ isFavorite(url), onToggleFavorite(url) }`, which adds the star and the `f` key. The page keeps its own favorites state; the viewer re-reads it after each toggle.
- `options.delete`: `{ onDelete(url) }`, which adds the delete button and the `d` key. `onDelete` confirms and deletes, and resolves `true` only once the file is gone.
- `options.onReverseSearch(file)`: adds "Find similar images" for images.

Grid cards and captions use `MediaCard.svelte` and `MediaMeta.svelte`, with formatting in `media-format.js`. The viewer keeps the legacy `.lightbox` markup and classes, so `app.css` applies to both, and shortcuts elsewhere can check `.lightbox:not([hidden])` to stay out of its way.
